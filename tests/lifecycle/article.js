const button=document.getElementById("advance")
const log=[document.readyState]
let phase=0
let hides=0
// The parser and async script can finish before the fetch responses
// that released them. A pending fetch makes this page ineligible for history.
let continued,finished
async function release(path){
    try{
        const response=await fetch(path)
        const body=await response.text()
        return response.ok && body==="ok"
    }catch{
        return false
    }
}
const mark=(step,title)=>{phase=step;button.textContent=title}
addEventListener("pagehide",event=>{if(event.persisted)hides++})
addEventListener("pageshow",event=>{
    if(!event.persisted)return
    const once=log.join(",")==="loading,interactive,async,complete"
    if(phase===3&&hides===1&&once)mark(4,"Restored")
    else if(phase===4&&hides===2&&once)mark(5,"Returned")
    else mark(0,"Incorrect restore")
})
document.addEventListener("DOMContentLoaded",()=>{
    log.push(document.readyState)
    if(phase===1 && document.getElementById("tail"))mark(2,"Interactive")
})
addEventListener("load",()=>{
    log.push(document.readyState)
    if(phase!==2||log.join(",")!=="loading,interactive,async,complete"){
        mark(0,"Incorrect load")
        return
    }
    Promise.all([continued,finished]).then(([tail,assets])=>{
        if(tail&&assets)mark(3,"Ready")
        else mark(0,"Incorrect load")
    })
})
button.addEventListener("click",event=>{
    if(!event.isTrusted)return
    if(phase===1)continued??=release("/continue")
    if(phase===2)finished??=release("/finish")
    if(phase===3)location.assign("/blocked")
    if(phase===4)location.assign("/bounce")
})
if(document.readyState==="loading"&&button&&!document.getElementById("tail")){
    const ack=new Image()
    ack.src="/early.png"
    document.body.appendChild(ack)
    mark(1,"Before EOF")
}
