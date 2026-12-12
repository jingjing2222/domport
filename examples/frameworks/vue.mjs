import { createApp, createSSRApp, h, onMounted, onUpdated, ref } from 'vue'

export const Counter = {
  props: ['onCommit','onPress','onRendered'],
  setup(props) {
    const count = ref(0)
    const left = ref(null)
    const action = ref(null)
    const hint = ref(null)
    function measure() {
      props.onRendered?.(count.value)
      const position = action.value.offsetWidth - hint.value.offsetWidth
      if (left.value !== position) left.value = position
      else props.onCommit(count.value)
    }
    onMounted(measure)
    onUpdated(measure)
    return () => h('section', {class:'counter'}, [
      h('h1', null, 'Vue'),
      h('input', { id:'note', type:'text', 'aria-label':'Note' }),
      h('button', {
        id:'action', type:'button', ref:action,
        class:count.value % 2 ? 'narrow' : 'wide',
        onClick(event) {
          props.onPress(event, event.currentTarget, count.value + 1)
          count.value++
        },
      }, 'Count ' + count.value),
      h('div', {id:'hint', role:'tooltip', ref:hint,
        style:left.value == null ? {} : {marginLeft:left.value + 'px'},
      }, 'Step ' + count.value),
    ])
  },
}

export function launch(root, onCommit, onPress, onRendered) {
  const create = root.hasChildNodes() ? createSSRApp : createApp
  create(Counter, {onCommit, onPress, onRendered}).mount(root)
}
