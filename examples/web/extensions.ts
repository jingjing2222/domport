// This is an isolated test app. Its P00 entry statically imports haptics
// and both native probes. Merely importing the modules never asks for access.
import { checkExtensions } from '../../contracts/fixtures/extensions.js'

const button = document.createElement('button')
button.textContent = 'Check extensions'
button.style.width = '280px'
button.style.height = '48px'
document.body.appendChild(button)

async function run() {
  const result = await checkExtensions()
  const { h1, h2, i, a } = result
  button.textContent = [h1, h2, i, a].map(item => item.status).join(' · ')
  Object.assign(globalThis, { extensionResults: result })
  return result
}

button.addEventListener('click', run)
// A test action, never a registry, grant or caller-selected method name.
Object.assign(globalThis, { checkExtensions: run })
