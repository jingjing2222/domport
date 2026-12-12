use std::{env, path::PathBuf};

fn main() {
    let header = "../../contracts/include/domport.h";
    println!("cargo:rerun-if-changed={header}");
    let accessibility = "src/accessibility/domport_accessibility.h";
    println!("cargo:rerun-if-changed={accessibility}");
    let forms = "src/forms/domport_forms.h";
    println!("cargo:rerun-if-changed={forms}");
    let pointer = "src/pointer/domport_pointer.h";
    println!("cargo:rerun-if-changed={pointer}");
    let extensions = "src/extensions/domport_extensions.h";
    println!("cargo:rerun-if-changed={extensions}");
    let text = "src/text/domport_text.h";
    println!("cargo:rerun-if-changed={text}");
    let recovery = "src/recovery/domport_recovery.h";
    println!("cargo:rerun-if-changed={recovery}");
    let remote = "src/remote/domport_remote.h";
    println!("cargo:rerun-if-changed={remote}");
    let sources = "src/sources/domport_sources.h";
    println!("cargo:rerun-if-changed={sources}");
    let images = "src/images/domport_images.h";
    println!("cargo:rerun-if-changed={images}");
    bindgen::Builder::default()
        .header(header)
        .header(extensions)
        .header(forms)
        .header(accessibility)
        .header(pointer)
        .header(text)
        .header(recovery)
        .header(remote)
        .header(sources)
        .header(images)
        .clang_arg("-I../../contracts/include")
        .allowlist_type("Dp.*")
        .allowlist_var("DP_.*")
        .allowlist_function("dp_.*")
        .derive_default(true)
        .generate_comments(true)
        .generate()
        .expect("generate the host ABI from domport.h")
        .write_to_file(PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("abi.rs"))
        .unwrap();
}
