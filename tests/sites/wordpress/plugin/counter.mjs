import { store, getContext } from '@wordpress/interactivity'

store('field-notes', {
  actions: {
    advance() {
      getContext().count += 1
    }
  }
})
walkLog.push('counter')
