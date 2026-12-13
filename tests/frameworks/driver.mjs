import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { names } from '../../examples/frameworks/build.mjs'
import { withSimulator } from '../../platforms/ios/RuntimeTests/simulator.mjs'
import { references, save } from './references.mjs'
import { checkHierarchy, checkKeyboardProgress, checkNative } from './checks.mjs'

export async function runFrameworks(provider) {
  const { values } = parseArgs({ options:Object.fromEntries(
    ['out','sha','platform','stage','head','base'].map(key => [key, {type:'string'}])) })
  assert(['ios','android'].includes(values.platform))
  if (provider) assert.equal(values.stage,'integration')
  const work = mkdtempSync(join(tmpdir(), 'domport-frameworks-'))
  const referenceDirectory = join(work,'references')
  try {
    const { fixtures, observations } = await references(referenceDirectory,provider)
    if (values.platform === 'ios') {
      process.env.DOMPORT_FRAMEWORK_FIXTURES = '1'
      withSimulator('frameworks', ({out, project, sim, test}) => {
        cpSync(referenceDirectory, join(out, 'references'), {recursive:true})
        const app = join(project,'platforms/ios/RuntimeTests/App')
        for (const file of ['RuntimePlayground.swift', 'RuntimeUITests.swift']) cpSync(join('tests/frameworks/ios',file),join(app,file))
        save(join(app,'variant.js'),Object.fromEntries(names.map(name => [name,
          readFileSync(join(out,'references/assets',name+'.json')).toString('base64')])))
        const traces = {}
        let suite
        try {
          suite = test('frameworks', ['testFrameworks'], 'RuntimeUITests/testFrameworks')
        } finally {
          try {
            const data = sim('get_app_container','dev.domport.playground','data')
            cpSync(join(data,'Documents'), join(out,'receipts'), {recursive:true})
          } catch (error) { console.error('Could not collect sandbox receipts', error.message) }
        }
        const archive = join(out,'frameworks-attachments')
        const files = JSON.parse(readFileSync(join(archive,'manifest.json'))).flatMap(row => row.attachments)
        for (const name of names) {
          traces[name] = JSON.parse(readFileSync(join(out,'receipts',name+'.json')))
          checkKeyboardProgress(traces[name], fixtures[name])
          checkNative(traces[name], fixtures[name], observations)
          for (const {phase, snapshot} of [...traces[name].records, {phase:'closed'}]) {
            const prefix = name+'-'+phase+'-hierarchy_'
            const hits = files.filter(file => file.suggestedHumanReadableName.startsWith(prefix))
            assert.equal(hits.length, 1, 'Missing XCTest hierarchy '+prefix)
            checkHierarchy('ios',name,phase,readFileSync(join(archive,hits[0].exportedFileName),'utf8'),snapshot?.nodes)
          }
        }
        return { suite, traces, references:'references/references.json' }
      })
    } else {
      const { android } = await import('./android.mjs')
      await android(values, referenceDirectory, fixtures, observations)
    }
  } finally {
    rmSync(work, {recursive:true, force:true})
  }
  return values
}
