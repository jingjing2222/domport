import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyTransitions } from './transitions.mjs'

const site = {url:'https://site.test/blog/',coreURL:'https://site.test/wp/'}
const box = (id,text='',tag='button') => ({id,text,tag,native:{attached:true,handle:100+id}})
const visitor = {'#reader':box(1,'Visitor'),'#sign-in':box(2,'','a'),'#recent-walks a':box(3,'','a')}
const post = {main:box(9,'Kestrels followed the ridge. 능선을 걷다.'),
  '#details':box(8,'The marked path crosses a low stone wall.'),'#read-details':box(7,'','a'),
  '#search-terms':box(6),'#find-walk button':box(5)}
const input = (id,type='tap',path) => ({id,type,path})
function walk() {
  const frames=[],events=[]
  function add(label,generation,nodes,actions=[],address={}) {
    const source=frames.at(-1)?.page.generation
    for(const action of actions) events.push({...action,generation:source})
    events.push({type:'present',generation})
    const page={surface:1,generation,request:generation,realmGeneration:generation,
      address:{path:'/blog/',query:[],fragment:'',...address},nodes:structuredClone(nodes)}
    frames.push({label,page,eventCount:events.length})
  }
  add('home',1,visitor)
  return {add,frames,events}
}
function check(log,changes) {
  const {frames,events}=log
  verifyTransitions({frames,events},site)
  for (const change of changes) {
    const row=structuredClone({frames,events})
    change(row.frames,row.events)
    assert.throws(()=>verifyTransitions(row,site),{code:'ERR_ASSERTION'})
  }
}

test('the history walk ties text hits to an actual link ancestor and restores the same fragment',()=>{
  const log=walk()
  const path='/blog/ridge-path/'
  log.add('post',3,post,[input(44,'tap',[144,103,101])],{path})
  log.add('fragment',3,post,[input(7,'activate')],{path,fragment:'details'})
  log.add('back-fragment',3,post,[],{path})
  log.add('back-home',5,visitor)
  log.add('forward-post',7,post,[],{path})
  log.add('forward-fragment',7,post,[],{path,fragment:'details'})
  check(log,[
    (_,e)=>{e[1].path=[144,104,101]}, (_,e)=>{e[1].path=[103,101]},
    (_,e)=>{e[1].type='activate'}, (_,e)=>{e[1].generation=3},
    (f)=>{f[2].page.request=8}, (f)=>{f[3].page.generation=f[3].page.realmGeneration=5},
    (f)=>{f[4].page.request=2}, (f)=>{f[5].page.surface=2}, (f)=>{f[6].page.address.fragment=''},
    (f)=>{f[2].page.nodes['#details'].text='Loading'}, (f)=>{f[1].page.address.path='/ridge-path/'},
    (f)=>{f[1].page.nodes.main.text='Kestrels followed the ridge.'}
  ])
})

test('search and form receipts require a fresh edit, one submit and the right response body',()=>{
  const log=walk()
  log.add('post',3,post,[input(3)],{path:'/blog/ridge-path/'})
  log.add('search',5,{main:box(10,'Ridge path · Kestrels followed'),'#note':box(11),
    '#send-note button':box(12)},[input(6),input(6,'edit'),input(5)],{query:['s']})
  log.add('post-redirect',7,{'#receipt':box(13,'Note received')},[input(11,'edit'),input(12)],{query:['sent']})
  check(log,[
    (f)=>{f[2].page.address.query=['sent']}, (f)=>{f[3].page.address.query=[]},
    (f)=>{f[2].page.nodes.main.text+=' On the coast we counted'},
    (f)=>{f[2].page.nodes.main.text='Ridge path'}, (f)=>{f[3].page.nodes['#receipt'].text='Sent?'},
    (_,e)=>{e[4].id=11}, (_,e)=>{e[4].type='tap'}, (_,e)=>{e[5].id=6},
    (_,e)=>{e[7].type='mount'}, (_,e)=>{e[8].id=55;e[8].path=[155,112]},
    (_,e)=>{e[9]=e[8]}, (_,e)=>e.push(input(12)), (f)=>{f[2].eventCount=f[1].eventCount}
  ])
})

test('login, logout and expiry bind the session to the core path and correct account state',()=>{
  const log=walk()
  const form={'#user_login':box(4),'#user_pass':box(5),'#wp-submit':box(6)}
  const member={'#reader':box(8,'Subscriber'),'#sign-out':box(9,'','a')}
  const login={path:'/wp/wp-login.php',query:['redirect_to']}
  log.add('first-login',3,form,[input(2)],login)
  log.add('first-subscriber',4,member,[input(4,'edit'),input(5),input(5,'edit'),input(6)])
  log.add('logout',6,visitor,[input(9)])
  log.add('second-login',8,form,[input(2)],login)
  log.add('second-subscriber',10,member,[input(4,'edit'),input(5,'edit'),input(6)])
  log.add('reload',12,visitor)
  check(log,[
    (f)=>{f[1].page.address.path='/blog/wp-login.php'}, (f)=>{f[1].page.nodes['#user_pass'].native.attached=false},
    (f)=>{f[2].page.nodes['#reader'].text='Visitor'}, (f)=>{f[3].page.nodes['#reader'].text='Subscriber'},
    (f)=>{f[4].page.request=3}, (f)=>{f[5].page.nodes['#sign-out']=null},
    (f)=>{f[6].page.generation=f[6].page.realmGeneration=10}, (f)=>{f[6].page.nodes['#reader'].text='Subscriber'},
    (_,e)=>{e[5].id=4}, (_,e)=>{e[6].generation=1}, (_,e)=>{e[8].id=2}
  ])
})
