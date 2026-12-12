//! Release-linked engine counters. The instrumented ABI is excluded from SDK
//! builds. This driver has no network, file URL, extension or storage grants.
use crate::{contract::*, document::Surface, vm::Vm};
use domport_core::{
    counters::{self, Counters, collect},
    dom::Document,
};
use rquickjs::{Ctx, Function, Object, Result as JsResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs::OpenOptions, io::Write, path::Path};

pub const MAX_INPUT: usize = 4 * 1024 * 1024;
const WARMUPS: usize = 5;
const SAMPLES: usize = 100;
const GEOMETRY: &str = include_str!("geometry.js");

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

// Observe private port methods when they are registered, including properties
// later replaced by the extended DOM implementation. Never expose either the
// port or a counter on globalThis. Nothing is installed in unmeasured realms.
pub(crate) fn observe_bindings<'js>(ctx: &Ctx<'js>, port: Object<'js>) -> JsResult<Object<'js>> {
    if !counters::active() {
        return Ok(port);
    }
    let instrument: Function = ctx.eval(
        r#"(port, enter) => {
        const apply = Reflect.apply
        return new Proxy(port, {set(target, key, value) {
            if (typeof value === 'function') {
                const method = value
                value = function (...args) { enter(); return apply(method, this, args) }
            }
            target[key] = value
            return true
        }})
    }"#,
    )?;
    let enter = Function::new(ctx.clone(), || counters::record(|c| c.binding_calls += 1))?;
    instrument.call((port, enter))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    sha: String,
    stage: String,
    platform: String,
    react_client: String,
    vue_hydrate: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Measurement {
    #[serde(flatten)]
    counters: Counters,
    layout_passes: u64,
    recomputed_inputs: u64,
    style_passes: u64,
    full_style_passes: u64,
    matched_elements: u64,
}

fn measured<T>(
    vm: &Vm<Document>,
    op: impl FnOnce() -> PortResult<T>,
) -> PortResult<(T, Measurement)> {
    let stats = || vm.with_document(|doc| Ok((doc.layout_stats(), doc.style_stats())));
    let (layout, style) = stats()?;
    let (result, counters) = collect(op);
    let value = result?;
    let (updated, computed) = stats()?;
    Ok((
        value,
        Measurement {
            counters,
            layout_passes: updated.passes - layout.passes,
            recomputed_inputs: updated.visits - layout.visits,
            style_passes: computed.passes - style.passes,
            full_style_passes: computed.full_passes - style.full_passes,
            matched_elements: computed.elements_matched - style.elements_matched,
        },
    ))
}

fn surface(id: u64) -> PortResult<Surface> {
    Surface::new(
        id,
        Viewport {
            width: 390.,
            height: 844.,
            scale: 2.,
        },
    )
}

// Exercise the real pending/ACK protocol and host wire encoder. This checks
// submission only. It is deliberately separate from physical presentation.
fn mount(surface: &Surface) -> PortResult<(u64, Value)> {
    let vm = surface.vm()?;
    let ((batch, wire), cost) = measured(&vm, || {
        let batch = surface.flush()?.ok_or(PortError::NotFound)?;
        let bytes = batch.encode_for_host(true, true)?;
        surface.ack(batch.generation, batch.revision, true)?;
        Ok((batch, bytes))
    })?;
    let (idle, idle_cost) = measured(&vm, || surface.flush())?;
    if idle.is_some() {
        return Err(PortError::Invalid);
    }
    let ops = serde_json::to_vec(&batch.ops).map_err(|_| PortError::Invalid)?;
    let created: Vec<_> = batch
        .ops
        .iter()
        .filter_map(|op| match op {
            MountOp::Create { view, .. } => Some(*view),
            _ => None,
        })
        .collect();
    Ok((
        batch.revision,
        json!({
            "cost":cost, "idle":idle_cost, "revision":batch.revision,
            "ops":batch.ops.len(),"opsHash":digest(&ops), "wireBytes":wire.len(),
            "creations":created.len(), "created":created,
        }),
    ))
}

fn geometry_document(id: u64, grid: bool) -> PortResult<(Surface, Value)> {
    let mut surface = surface(id)?;
    let script = format!("({GEOMETRY})({grid})");
    let (loaded, boot) = collect(|| surface.load_script(&script, "engine.js"));
    loaded?;
    let (_, initial) = mount(&surface)?;
    Ok((surface, json!({"boot":boot, "mount": initial})))
}

fn geometry_step(surface: &Surface, n: usize, cold: bool) -> PortResult<Value> {
    let vm = surface.vm()?;
    let mutate = format!("mutate({n})");
    let (_, write) = measured(&vm, || vm.execute(&mutate))?;
    if cold {
        vm.with_document(|doc| {
            doc.cold_layout_for_probe();
            Ok(())
        })?;
    }
    let (frames, read) = measured(&vm, || vm.eval::<String>("readGeometry()"))?;
    let (sum, repeat) = measured(&vm, || vm.eval::<f64>("unchangedReads()"))?;
    if !sum.is_finite() || sum <= 0. {
        return Err(PortError::Invalid);
    }
    let (_, mount) = mount(surface)?;
    let snapshot: Value = serde_json::from_str(&frames).map_err(|_| PortError::Invalid)?;
    Ok(json!({
        "write":write, "read":read,"repeat":repeat, "checksum":sum,
        "geometry":snapshot, "mount":mount
    }))
}

fn geometry(grid: bool) -> PortResult<Value> {
    let id = if grid { 3 } else { 1 };
    let (incremental, boot) = geometry_document(id, grid)?;
    let (reference, cold_boot) = geometry_document(id + 1, grid)?;
    let mut rows = Vec::with_capacity(SAMPLES + WARMUPS);
    for n in 0..WARMUPS + SAMPLES {
        let actual = geometry_step(&incremental, n, false)?;
        let cold = geometry_step(&reference, n, true)?;
        rows.push(json!({"index":n,"warmup":n < WARMUPS, "incremental":actual, "full":cold}));
    }
    Ok(json!({"initial":boot,"reference":cold_boot,"rows":rows}))
}

fn state(surface: &mut Surface, generation: u64, input: &str) -> PortResult<Value> {
    let bytes = surface.inspect_framework_fixture(generation, input)?;
    serde_json::from_slice(&bytes).map_err(|_| PortError::Invalid)
}

fn framework(id: u64, source: &str, hydrate: bool) -> PortResult<Value> {
    // Match W06's entire two-tap session for every independent sample. Each
    // session has its own document policy, resource budget and module cache.
    let mut rows = Vec::with_capacity(SAMPLES + WARMUPS);
    for n in 0..WARMUPS + SAMPLES {
        rows.push(framework_session(id + 2 * n as u64, n, source, hydrate)?);
    }
    Ok(json!({"rows":rows}))
}

fn framework_session(id: u64, index: usize, source: &str, hydrate: bool) -> PortResult<Value> {
    let mut surface = surface(id)?;
    let (loaded, boot) = collect(|| surface.load_framework_fixture(source.as_bytes()));
    let generation = loaded?;
    let (mut revision, initial) = mount(&surface)?;
    let vm = surface.vm()?;
    let mut first = state(&mut surface, generation, "")?;
    let mut hydration = Value::Null;
    if hydrate {
        if !first["report"].is_null() {
            return Err(PortError::Invalid);
        }
        let (result, cost) = measured(&vm, || state(&mut surface, generation, "preserved"))?;
        first = result;
        // Hydration can retain every native prop, so a batch is optional.
        let (batch, activity) = measured(&vm, || {
            if let Some(batch) = surface.flush()? {
                revision = batch.revision;
                surface.ack(generation, revision, true)?;
                return Ok(Some(batch.encode_for_host(true, true)?.len()));
            }
            Ok(None)
        })?;
        hydration = json!({"cost":cost,"submission":activity,"wireBytes":batch});
    }
    let input_digest = digest(source.as_bytes());
    if first["digest"] != input_digest {
        return Err(PortError::Invalid);
    }
    let view_id = first["nodes"]["action"]["id"]
        .as_u64()
        .ok_or(PortError::Invalid)?;
    let mut last = first.clone();
    let mut actions = Vec::with_capacity(2);
    for n in 0..2 {
        let frame: Frame = serde_json::from_value(last["nodes"]["action"]["frame"].clone())
            .map_err(|_| PortError::Invalid)?;
        let tap = Tap {
            surface_id: id,
            generation,
            revision,
            view_id,
            x: frame.x + frame.width / 2.,
            y: frame.y + frame.height / 2.,
            monotonic_ns: (n as u64 + 1) * 100_000_000,
        };
        let (_, cost) = measured(&vm, || surface.click(tap))?;
        let (next, submission) = mount(&surface)?;
        revision = next;
        let current = state(&mut surface, generation, "")?;
        let array = |value: &Value, key: &str| {
            value["report"][key]
                .as_array()
                .map(Vec::len)
                .ok_or(PortError::Invalid)
        };
        let commits = array(&current, "frameworkCommits")?
            .checked_sub(array(&last, "frameworkCommits")?)
            .ok_or(PortError::Invalid)?;
        let settled = array(&current, "commits")?
            .checked_sub(array(&last, "commits")?)
            .ok_or(PortError::Invalid)?;
        actions.push(json!({
            "count":n+1, "cost":cost, "mount":submission,
            "frameworkCommits":commits, "settledUpdates":settled,
            "action":current["nodes"]["action"], "diagnostics":current["diagnostics"]
        }));
        last = current;
    }
    Ok(json!({
        "index":index,"warmup":index < WARMUPS,"surface":id,"generation":generation,
        "boot":boot,"mount":initial,"hydration":hydration,"digest":input_digest,
        "initial":first["report"],"actions":actions,"report":last["report"]
    }))
}

fn execute(bytes: &[u8]) -> PortResult<Value> {
    let input: Input = serde_json::from_slice(bytes).map_err(|_| PortError::Invalid)?;
    let block = geometry(false)?;
    let grid = geometry(true)?;
    let react = framework(5, &input.react_client, false)?;
    let vue = framework(6, &input.vue_hydrate, true)?;
    Ok(json!({
        "protocol":1,"sha":input.sha,"platform":input.platform,"stage":input.stage,
        "inputSha256":digest(bytes), "geometrySha256":digest(GEOMETRY.as_bytes()),
        "os":std::env::consts::OS,"arch":std::env::consts::ARCH,
        "release":!cfg!(debug_assertions),"simulator":cfg!(target_abi="sim"),
        "warmups":WARMUPS,"samples":SAMPLES,
        "block":block,"grid":grid,"react":react,"vue":vue
    }))
}

pub fn run(input: &[u8], path: &Path) -> Result<(), String> {
    if input.is_empty() || input.len() > MAX_INPUT {
        return Err("invalid engine workload size".into());
    }
    let report = std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("engine-document".into())
            .stack_size(8 * 1024 * 1024)
            .spawn_scoped(scope, || execute(input))
            .map_err(|error| error.to_string())?
            .join()
            .map_err(|_| "document thread failed".to_owned())?
            .map_err(|error| format!("{error:?}"))
    })?;
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    let mut output = std::io::BufWriter::new(file);
    serde_json::to_writer(&mut output, &report).map_err(|e| e.to_string())?;
    output
        .flush()
        .and_then(|_| output.get_ref().sync_all())
        .map_err(|e| e.to_string())
}
