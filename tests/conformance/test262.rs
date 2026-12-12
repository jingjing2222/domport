use domport_core::dom::Document;
use domport_runtime::{conformance_checks::negative_module, contract::*, vm::Vm};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Negative {
    phase: String,
    #[serde(rename = "type")]
    class: String,
}
#[derive(Deserialize)]
struct Case {
    path: String,
    variant: String,
    imports: Vec<String>,
    harness: Vec<String>,
    r#async: bool,
    negative: Option<Negative>,
}
#[derive(Deserialize)]
pub struct Suite {
    suite: String,
    commit: String,
    tree: String,
    texts: HashMap<String, String>,
    hashes: HashMap<String, String>,
    cases: Vec<Case>,
}
fn url(path: &str) -> String {
    format!("https://test262.invalid/{path}")
}
fn failed(reason: impl Into<String>) -> PortError {
    PortError::Exception(reason.into())
}

impl Suite {
    fn run(&self, n: usize, case: &Case) -> PortResult<&'static str> {
        let start = Instant::now();
        let vm = Vm::new(Document::new(
            DocumentId {
                surface: n as u64 + 1,
                generation: 1,
            },
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )?)?;
        let path = url(&case.path);
        vm.set_script_base(&path)?;
        // The official doneprintHandle.js reports $DONE via print.
        vm.execute("globalThis.__test262PrintLog=[];globalThis.print=(s)=>__test262PrintLog.push(String(s))")?;
        for name in &case.harness {
            vm.eval_at::<()>(&self.texts[name], &url(name))?;
        }
        let source = &self.texts[&case.path];
        for name in &case.imports {
            if *name != case.path || case.variant != "module" {
                vm.register_module(&url(name), &self.texts[name])?;
            }
        }
        if let Some(negative) = &case.negative {
            if case.variant != "module"
                || !negative_module(&vm, &path, source, &negative.phase, &negative.class)?
            {
                return Err(failed(format!(
                    "Expected {} {} with matching constructor",
                    negative.phase, negative.class
                )));
            }
            return Ok("negative-phase-and-constructor");
        }
        let mut module = match case.variant.as_str() {
            "module" => vm.execute_module(&path, source)?,
            "sloppy" | "strict" => {
                let code = if case.variant == "strict" {
                    format!("\"use strict\";\n{source}")
                } else {
                    source.to_owned()
                };
                vm.eval_at::<()>(&code, &path)?;
                Evaluation::Complete
            }
            _ => return Err(PortError::Invalid),
        };
        loop {
            if start.elapsed() > Duration::from_secs(5) {
                return Err(failed("Execution timed out"));
            }
            match &module {
                Evaluation::Exception(e) => return Err(failed(e.clone())),
                Evaluation::Awaiting(id) => module = vm.poll_module(*id)?,
                Evaluation::Complete => {
                    let log: Vec<String> = vm.eval("__test262PrintLog")?;
                    let done = log
                        .iter()
                        .filter(|s| s.starts_with("Test262:AsyncTest"))
                        .collect::<Vec<_>>();
                    if !case.r#async && done.is_empty() {
                        return Ok("normal-completion");
                    }
                    if !done.is_empty() {
                        if case.r#async && done.len() == 1 && done[0] == "Test262:AsyncTestComplete"
                        {
                            return Ok("single-async-completion");
                        }
                        return Err(failed(format!("Unexpected completion signals {done:?}")));
                    }
                }
            }
            let count = vm.run_tasks(start.elapsed().as_nanos() as u64)?;
            if count == 0 {
                std::thread::sleep(Duration::from_millis(1))
            }
        }
    }

    pub fn execute(&self, out: &mut impl Write, sha: &str) -> std::io::Result<bool> {
        let epoch = Instant::now();
        assert_eq!(self.suite, "test262");
        assert_eq!(self.cases.len(), 208);
        assert_eq!(self.texts.len(), self.hashes.len());
        for (name, text) in &self.texts {
            assert_eq!(
                format!("{:x}", Sha256::digest(text.as_bytes())),
                self.hashes[name]
            );
        }
        let mut executed = HashSet::new();
        let mut passed = 0;
        for (n, case) in self.cases.iter().enumerate() {
            assert!(executed.insert((&case.path, &case.variant)));
            let started = Instant::now();
            let result = self.run(n, case);
            let status = if result.is_ok() {
                passed += 1;
                "PASS"
            } else {
                "FAIL"
            };
            let row = json!({"suite":self.suite,"sha":sha,"completion":result.as_ref().ok(),
                "surfaceId":(n+1).to_string(),"generation":"1",
                "monotonicNs":epoch.elapsed().as_nanos().to_string(),"commit":self.commit,"tree":self.tree,
                "os":std::env::consts::OS,"arch":std::env::consts::ARCH,
                "path":case.path,"variant":case.variant,"hash":self.hashes[&case.path],
                "status":status,"durationUs":started.elapsed().as_micros(),
                "reason":result.err().map(|e|Value::String(format!("{e:?}")))});
            writeln!(out, "{row}")?;
            out.flush()?;
        }
        eprintln!(
            "Test262 {passed}/{} variants passed on {}",
            executed.len(),
            std::env::consts::OS
        );
        Ok(passed == executed.len())
    }
}
