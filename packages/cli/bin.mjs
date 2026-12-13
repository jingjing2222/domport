#!/usr/bin/env node
import { main } from './index.js'
try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
