(function installActivation(dom, services) {
  'use strict'
  const {call, current, absolute, navigate}=services
  const attr=(el,name)=>el?.getAttribute?.(name)
  const submit=(form,button,interactive)=>{
    if(interactive){
      const event=new Event('submit',{bubbles:true,cancelable:true})
      Object.defineProperty(event,'submitter',{value:button})
      if(!form.dispatchEvent(event))return
    }
    if(!form.isConnected)return
    const action=attr(button,'formaction')??attr(form,'action')
    const target=new URL(action?absolute(action):current())
    const method=(attr(button,'formmethod')??attr(form,'method')??'get').toUpperCase()
    if(method==='DIALOG')return
    const entries=new URLSearchParams()
    for(const field of form.querySelectorAll('input,button,select,textarea')){
      const name=attr(field,'name'),kind=(attr(field,'type')??(field.localName==='button'?'submit':'text')).toLowerCase()
      if(!name||field.disabled||field.hasAttribute('disabled'))continue
      if(['checkbox','radio'].includes(kind)&&!field.checked)continue
      if(['button','submit','file','reset','image'].includes(kind)&&field!==button)continue
      const value=field.value??attr(field,'value')??field.textContent??''
      entries.append(name,String(value).replace(/\r\n|\r|\n/g,'\r\n'))
    }
    const body=entries.toString()
    if(method!=='POST')target.search=body
    call('navigate',{url:target.href,method,form:true,body})
  }
  if(globalThis.HTMLFormElement){
    HTMLFormElement.prototype.submit=function(){submit(this,null,false)}
    HTMLFormElement.prototype.requestSubmit=function(button=null){submit(this,button,true)}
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
      if(node.disabled||node.hasAttribute('disabled'))return
      const type=(attr(node,'type')??(tag==='button'?'submit':'text')).toLowerCase()
      if(type==='submit'||type==='image'){
        const form=node.form??node.closest('form')
        if(form)submit(form,node,true)
      }
      return
    }
  }
})
