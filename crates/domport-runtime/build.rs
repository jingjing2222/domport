//! Precompile only our reviewed installers with the exact QuickJS used by
//! the runtime. No application, downloaded script or OTA code goes here.
use rquickjs::{Context, Ctx, Runtime, qjs};
use std::{env, ffi::CString, fs, path::Path};

// Installation order is observable (for example, Range uses Node).
const INSTALLERS: &[&str] = &[
    "src/web/nodes.js",
    "src/web/traversal.js",
    "src/web/elements.js",
    "src/web/attributes.js",
    "src/web/documents.js",
    "src/web/range.js",
    "src/resources/elements.js",
    "src/web/style.js",
    "src/web/mutations.js",
    "src/web/tasks.js",
    "src/web/attached.js",
    "src/scripts/elements.js",
    "src/web/workers.js",
    "src/pointer/input.js",
    "src/forms/editing.js",
    "src/accessibility/actions.js",
    "src/lifecycle/linked.js",
    "src/lifecycle/install.js",
];

fn compile(ctx: &Ctx<'_>, key: &str, source: &str) {
    let raw = ctx.as_raw().as_ptr();
    let js = CString::new(source).expect("NUL in built-in source");
    let flags =
        qjs::JS_EVAL_TYPE_GLOBAL | qjs::JS_EVAL_FLAG_STRICT | qjs::JS_EVAL_FLAG_COMPILE_ONLY;
    // SAFETY: the C strings live for the entire call. QuickJS receives the
    // length without the trailing NUL, as in Ctx::eval.
    let script = unsafe {
        qjs::JS_Eval(
            raw,
            js.as_ptr(),
            js.as_bytes().len() as _,
            c"eval_script".as_ptr(),
            flags as i32,
        )
    };
    if unsafe { qjs::JS_IsException(script) } {
        panic!("compiling {key}: {:?}", ctx.catch());
    }
    let mut len = 0;
    // SAFETY: JS_WriteObject borrows the compiled program. Release it once,
    // including if serialization failed. The output is independently owned.
    let data = unsafe {
        let data = qjs::JS_WriteObject(raw, &mut len, script, qjs::JS_WRITE_OBJ_BYTECODE as i32);
        qjs::JS_FreeValue(raw, script);
        data
    };
    if data.is_null() {
        panic!("serializing {key}: {:?}", ctx.catch());
    }
    // SAFETY: data is a live allocation of len bytes from this context.
    let bytes = unsafe { std::slice::from_raw_parts(data, len as usize) };
    let result = fs::write(Path::new(&env::var_os("OUT_DIR").unwrap()).join(key), bytes);
    unsafe { qjs::js_free(raw, data.cast()) };
    result.expect("write built-in");
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let host = if cfg!(target_endian = "little") {
        "little"
    } else {
        "big"
    };
    assert_eq!(
        env::var("CARGO_CFG_TARGET_ENDIAN").unwrap(),
        host,
        "QuickJS bytecode endianness"
    );
    let runtime = Runtime::new().unwrap();
    let context = Context::full(&runtime).unwrap();
    context.with(|ctx| {
        let file = |name: &str, path: &str| {
            println!("cargo:rerun-if-changed={path}");
            let source = fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"));
            compile(&ctx, name, &source);
        };
        file("dom.qbc", "src/bindings/dom.js");
        file("idl.qbc", "src/web/idl.js");
        file("bindings.qbc", "../../generated/webidl/bindings.js");
        let mut list = String::from("&[\n");
        for (index, path) in INSTALLERS.iter().enumerate() {
            let key = format!("installer-{index}.qbc");
            file(&key, path);
            list.push_str(&format!("    Builtin(include_bytes!({key:?})),\n"));
        }
        list.push_str("]\n");
        fs::write(
            Path::new(&env::var_os("OUT_DIR").unwrap()).join("installers.rs"),
            list,
        )
        .unwrap();

        // Only the unit test module includes these outputs in its binary.
        compile(
            &ctx,
            "closure.qbc",
            r#"(() => {
            let calls = 0
            return function () {
                if (this !== undefined) return -1
                globalThis.seen = (globalThis.seen || 0) + 1
                return ++calls * 10 + globalThis.seen
            }
        })()"#,
        );
        compile(
            &ctx,
            "guard.qbc",
            "if (!globalThis.allow) throw Error('locked'); (() => 47)",
        );
        compile(&ctx, "one.qbc", "(() => globalThis.marker + 1)");
        compile(&ctx, "two.qbc", "(() => globalThis.marker + 2)");
    });
}
