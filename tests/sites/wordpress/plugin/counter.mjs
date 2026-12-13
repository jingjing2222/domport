import '@wordpress/block-library/navigation/view'
import { store, getContext, getElement } from '@wordpress/interactivity'

store('field-notes', {
  callbacks: {
    ready() {
      getElement().ref.removeAttribute('disabled')
    }
  },
  actions: {
    advance() {
      getContext().count += 1
      walkLog.push('step:' + getContext().count)
    }
  }
})
walkLog.push('counter')
