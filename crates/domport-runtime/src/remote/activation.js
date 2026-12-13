(function installActivation(dom, services) {
  'use strict'
  const {call, current, absolute, navigate}=services
  const attr=(el,name)=>el?.getAttribute?.(name)
  const typeOf=el=>{
    const type=(attr(el,'type')??'').toLowerCase()
    return el?.localName==='button'&&!['button','reset'].includes(type)?'submit':type
  }
  const submitButton=el=>el instanceof HTMLButtonElement&&typeOf(el)==='submit'||
    el instanceof HTMLInputElement&&['submit','image'].includes(typeOf(el))
  const disabled=field=>{
    if(field.disabled||field.hasAttribute('disabled'))return true
    for(let p=field.parentElement;p;p=p.parentElement){
      if(p.localName==='datalist')return true
      if(p.localName==='fieldset'&&p.hasAttribute('disabled')){
        const legend=Array.from(p.children).find(child=>child.localName==='legend')
        if(!legend?.contains(field))return true
      }
    }
    return false
  }
  const submit=(form,button,interactive)=>{
    if(interactive){
      const event=new Event('submit',{bubbles:true,cancelable:true})
      Object.defineProperty(event,'submitter',{value:button})
      if(!form.dispatchEvent(event))return
    }
    if(!form.isConnected||(button&&button.form!==form))return
    const action=attr(button,'formaction')??attr(form,'action')
    const target=new URL(action?absolute(action):current())
    const verb=(attr(button,'formmethod')??attr(form,'method')??'get').toUpperCase()
    const method=['POST','DIALOG'].includes(verb)?verb:'GET'
    if(method==='DIALOG')return
    const entries=new URLSearchParams()
    const normalized=value=>String(value).replace(/\r\n|\r|\n/g,'\r\n')
    // Serialization follows the form owner in tree order, including external
    // controls. form.elements omits image inputs, even when one submitted.
    const fields=button&&typeOf(button)==='image'?
      Array.from(form.getRootNode().querySelectorAll('input,button,select,textarea')).filter(el=>el.form===form):
      form.elements
    for(const field of fields){
      if(disabled(field))continue
      const name=normalized(attr(field,'name')??''),kind=typeOf(field)
      if(kind==='image'&&field===button){
        const prefix=name?name+'.':''
        entries.append(prefix+'x','0')
        entries.append(prefix+'y','0')
        continue
      }
      if(!name||['button','submit','file','reset','image'].includes(kind)&&field!==button)continue
      const toggle=['checkbox','radio'].includes(kind)
      if(toggle&&!field.checked)continue
      if(field.localName==='select'){
        const selected=Array.from(field.selectedOptions)
        if(!field.multiple&&!selected.length&&field.size<=1){
          const first=Array.from(field.options).find(o=>!o.disabled&&!o.parentElement?.disabled)
          if(first)selected.push(first)
        }
        for(const option of selected){
          if(!option.disabled&&!option.parentElement?.disabled)entries.append(name,normalized(option.value))
        }
        continue
      }
      const value=toggle&&!field.hasAttribute('value')?'on':field.value??attr(field,'value')??''
      entries.append(name,normalized(value))
    }
    const body=entries.toString()
    // Form submission replaces the query even when the entry list is empty.
    // A bare '?' survives before the fragment in the serialized URL.
    if(method!=='POST')target.search='?'+body
    call('navigate',{url:target.href,method,form:true,body})
  }
  if(globalThis.HTMLFormElement){
    HTMLFormElement.prototype.submit=function(){submit(this,null,false)}
    HTMLFormElement.prototype.requestSubmit=function(button=null){
      if(button!==null){
        if(!submitButton(button))throw new TypeError('Expected a submit button')
        if(button.form!==this)throw new DOMException('Submitter belongs to a different form','NotFoundError')
      }
      submit(this,button,true)
    }
  }
  dom.activationBehavior=(path,event)=>{
    if(!(event instanceof MouseEvent)||event.type!=='click'||event.button>0)return
    for(const node of path){
      const tag=node?.localName
      if(!tag)continue
      if((tag==='a'||tag==='area')&&node.hasAttribute('href')){
        if(node.isConnected)navigate(attr(node,'href'))
        return
      }
      if(tag!=='button'&&tag!=='input')continue
      if(disabled(node))return
      if(submitButton(node)){
        const form=node.form
        if(form)submit(form,node,true)
      }
      return
    }
  }
})
