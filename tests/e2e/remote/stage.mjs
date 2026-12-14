import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const tests = dirname(fileURLToPath(import.meta.url))
const root = realpathSync(join(tests, '../../..'))
const marker = '// Domport isolated remote observation'
const cfg = '#[cfg(feature = "remote-observation")]'
const feature = '[features]\n'
const rust = 'crates/domport-runtime/'
const ffi = 'crates/domport-ffi/'

export function patch(file, before, after) {
  const text = readFileSync(file, 'utf8')
  assert.equal(text.split(before).length, 2, 'Missing or ambiguous test integration point in ' + file)
  writeFileSync(file, text.replace(before, () => after))
}

function observeSendFailures({stage,append,source}) {
  // Carry a closed error classification across the existing transport
  // channel. The ordinary response reason and JS rejection stay unchanged.
  const networkTransport = source(rust + 'src/network/transport.rs')
  const exchange = source(rust + 'src/network/exchange.rs')
  stage('send_probe.rs', rust + 'src/network/send_probe.rs')
  append(rust + 'src/network/transport.rs', cfg +
    '\n#[path = "send_probe.rs"] pub(super) mod send_probe;')
  const failure = "    Failure(&'static str),"
  patch(networkTransport,failure,failure+'\n    '+cfg+
    "\n    SendFailure(&'static str, send_probe::SendDetail),")
  const publish = 'let _ = sender.send(Event::Failure(reason)).await;'
  patch(networkTransport,publish,cfg+`
                let failure = Event::SendFailure(reason, send_probe::SendDetail::capture(&err));
                #[cfg(not(feature = "remote-observation"))]
                let failure = Event::Failure(reason);
                let _ = sender.send(failure).await;`)
  const failed = 'Event::Failure(reason) => Err(reason.into()),'
  patch(exchange,failed,failed+'\n            '+cfg+`
            Event::SendFailure(reason, detail) => {
                c.observe_send_failure(self.id(), detail);
                Err(reason.into())
            }`)
}

// Staging never edits the product checkout. The generated test build is
// rejected unless the exact Rust feature is present in its own manifests.
function instrument(project) {
  assert.notEqual(realpathSync(project), root)
  const source = file => join(project, file)
  const append = (path, text) => appendFileSync(source(path), '\n' + marker + '\n' + text + '\n')
  const stage = (name, destination) => copyFileSync(join(tests, name), source(destination))
  stage('page.rs', rust + 'src/lifecycle/observation.rs')
  stage('ffi.rs', ffi + 'src/observation.rs')
  patch(source(rust + 'Cargo.toml'), feature, feature + 'remote-observation = []\n')
  patch(source(ffi + 'Cargo.toml'), feature, feature +
    'default = ["remote-observation"]\nremote-observation = ["domport-runtime/remote-observation"]\n')
  append(rust + 'src/lifecycle/mod.rs', cfg + '\nmod observation;')
  // Observe JS fetch/XHR in the isolated host. Resource traces alone cannot
  // show if a click reached a binding, or if a reply reached this VM.
  observeSendFailures({stage,append,source})
  const bindings = source(rust + 'src/network/bindings.rs')
  stage('request_probe.rs', rust + 'src/network/request_probe.rs')
  append(rust + 'src/network/bindings.rs', cfg + '\n#[path = "request_probe.rs"] mod request_probe;')
  const state = 'pub(super) struct State {'
  patch(bindings,state,state+'\n    '+cfg+'\n    probe: RefCell<request_probe::RequestProbe>,'+
    '\n    '+cfg+'\n    resource_sends: RefCell<request_probe::ResourceSends>,')
  const init = 'requests: RefCell::default(),'
  patch(bindings,init,init+'\n            '+cfg+'\n            probe: RefCell::default(),'+
    '\n            '+cfg+'\n            resource_sends: RefCell::default(),')
  patch(bindings,'let id = self.start_with(r, opts)?;',cfg+`
                self.web.probe.borrow_mut().begin(&r);
                let attempt = self.start_with(r, opts);
                `+cfg+`
                self.web.probe.borrow_mut().admitted(attempt.as_ref().ok().copied());
                let id = attempt?;`)
  const incoming = 'let Some(part) = self.registration_part(id, part) else {\n            return Ok(true);\n        };'
  patch(bindings,incoming,incoming+'\n        '+cfg+
    '\n        self.web.probe.borrow_mut().received(id, &part, self.locally_served(id));')
  // Do not keep a RefCell borrow across a JS turn. The hook can start a new
  // request before delivery of the preceding one returns.
  const delivery = 'deliver(ctx, hook, id, part)\n        })?;'
  patch(bindings,delivery,delivery+'\n        '+cfg+'\n        self.web.probe.borrow_mut().delivered(id);')
  // Observe actual completed W11 local cache hits. Never infer hits from a
  // missing wire request or conflate them with 304 validation responses.
  const transport = source(rust + 'src/lifecycle/transport.rs')
  const requests = 'pub(super) struct Requests {'
  patch(transport,requests,requests + '\n    ' + cfg +
    '\n    pub(super) local: std::collections::BTreeMap<RequestId, Url>,')
  const publish = 'if let Some(record) = publish {'
  patch(transport,publish,publish + '\n                ' + cfg + `
                if record.local && matches!(part, ResponsePart::End)
                    && let Ok(mut url) = Url::parse(&record.url)
                {
                    url.set_query(None);
                    url.set_fragment(None);
                    self.local.insert(id, url);
                }`)
  append(rust + 'src/scripts/mod.rs', cfg + `
impl Scripts {
    pub(crate) fn remote_events(&self) -> Vec<Trace> {
        self.trace.borrow().iter().cloned().collect()
    }
}`)
  append(rust + 'src/policy/mod.rs', cfg + `
impl DocumentPolicy {
    pub(crate) fn remote_grants(&self) -> usize { self.0.enabled.borrow().len() }
}`)
  append(ffi + 'src/lib.rs', cfg + '\nmod observation;')
  const record = 'write_out(out, encode(&work))?;'
  patch(source(ffi + 'src/extensions/entry.rs'), record,
    record + '\n                ' + cfg +
    '\n                crate::observation::DELIVERIES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);')
  append('contracts/include/domport.h', `
#ifdef __cplusplus
extern "C" {
#endif
DpStatus dp_test_observe_remote(DpHandle handle, DpBytes query, DpBuffer *out);
#ifdef __cplusplus
}
#endif`)
}

export async function withBuild(sha, use) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  assert.equal(git('rev-parse', 'HEAD').trim(), sha)
  const work = mkdtempSync(join(tmpdir(), 'domport-remote-'))
  const project = join(work, 'project')
  try {
    for (const path of git('ls-files', '-z').split('\0').filter(Boolean)) {
      mkdirSync(dirname(join(project, path)), { recursive: true })
      copyFileSync(join(root, path), join(project, path))
    }
    for (const folder of ['', 'examples/rn', 'packages/react-native', 'packages/cli', 'packages/codegen']) {
      const modules = join(root, folder, 'node_modules')
      if (existsSync(modules)) symlinkSync(modules, join(project, folder, 'node_modules'), 'dir')
    }
    instrument(project)
    return await use({ work, project, sha })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
