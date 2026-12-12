import { launch } from './app.mjs'

const root = document.getElementById('root')
const button = () => document.getElementById('action')
const input = () => document.getElementById('note')
const initialButton = button()
const initialInput = input()
const commits = []
const frameworkCommits = []
const frames = []
const clicks = []
const responses = []
const errors = []
let firstButton
let firstInput

function sample(count) {
  const action = button()
  const hint = document.getElementById('hint')
  const bounds = action.getBoundingClientRect()
  const tip = hint.getBoundingClientRect()
  return { count, label: action.textContent, tip: hint.textContent, width: action.offsetWidth,
    hintWidth: hint.offsetWidth, delta: Math.round(tip.left - bounds.left),
    margin: getComputedStyle(hint).marginLeft, active: document.activeElement === input(),
    note: input().value, sameButton: action === firstButton, sameInput: input() === firstInput }
}
function onCommit(count) {
  firstButton ??= button()
  firstInput ??= input()
  commits.push(sample(count))
  requestAnimationFrame(() => frames.push(sample(count)))
}
function onPress(event, target, count) {
  clicks.push({ count, type: event.type, trusted:event.isTrusted, target:target.id })
  import('./action.mjs').then(({send}) => send(count))
    .then(text => responses.push(text), error => errors.push(String(error)))
}

// The browser and both native test hosts read this same application report.
globalThis.frameworkState = () => JSON.stringify({
  hydration: !!initialButton, preservedButton: !initialButton || initialButton === button(),
  preservedInput: !initialInput || initialInput === input(),
  frameworkCommits, commits, frames, clicks, responses, errors,
})
// A tooltip measurement can schedule another render before the settled
// onCommit observation. Keep both framework commits distinct from rAF.
launch(root, onCommit, onPress, count => frameworkCommits.push(count))
