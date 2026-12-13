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
