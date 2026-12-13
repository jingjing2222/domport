use domport_core::dom::Document;
use domport_runtime::{
    contract::*,
    loader::HtmlLoader,
    vm::Vm,
    web::{Execution, ReadyState, WebTarget},
};
use std::{
    rc::Rc,
    time::{Duration, Instant},
};

const ID: DocumentId = DocumentId {
    surface: 91,
    generation: 11,
};
const NEXT: DocumentId = DocumentId {
    surface: 91,
    generation: 12,
};
const VP: Viewport = Viewport {
    width: 360.,
    height: 720.,
    scale: 3.,
};
const BASE: &str = "https://fixture.test/app/index.html";

fn page() -> PortResult<Vm<Document>> {
    let vm = Vm::new(Document::new(ID, VP)?)?;
    vm.set_script_base(BASE)?;
    vm.execute(r#"
      function check(v, label) { if (!v) throw Error(label) }
      function throws(name, fn) {
        try { fn() }
        catch (error) {
          if (error.name !== name) throw Error('Expected ' + name + ', received ' + error)
          if (name !== 'TypeError' && !(error instanceof DOMException)) throw Error('Expected DOMException')
          return error
        }
        throw Error('Missing ' + name)
      }
      const trace = []
    "#)?;
    Ok(vm)
}

fn expect(vm: &Vm<Document>, expected: &str) -> PortResult<()> {
    let trace: String = vm.eval("trace.join('|')")?;
    assert_eq!(vm.take_diagnostics(), Vec::<String>::new());
    assert_eq!(trace, expected);
    Ok(())
}

#[cfg_attr(test, test)]
pub fn bindings() -> PortResult<()> {
    let vm = page()?;
    vm.execute(include_str!("control-cases.js"))?;
    vm.execute(r#"
      const detail = new Number(7), error = new TypeError('oops', {cause:detail})
      const copyError = structuredClone([error,detail,error])
      check(copyError[0] === copyError[2] && copyError[0].cause === copyError[1], 'Error identity and cause')
      const body = document.body
      const live = body.childNodes
      check(window instanceof Window && window instanceof EventTarget, 'global inheritance')
      check(live instanceof NodeList && body.children instanceof HTMLCollection, 'collection prototypes')
      check(document.body === body && body.childNodes === live, 'SameObject')
      const el = document.createElement({toString(){ body.dataset.converted = 1; return 'DIV' }})
      check(body.dataset.converted === '1' && el.localName === 'div', 'reentrant conversion')
      const text = new Text('abcd')
      body.append(el, text, new Comment('data'))
      check(live.item(0) === el && live[1] === text && live.length === 3, 'live list')
      check(text instanceof CharacterData && text.splitText(2).wholeText === 'abcd', 'Text')
      check(text.substringData(2**32+1,1)==='b', 'unsigned long wrap')
      check(throws('IndexSizeError', () => text.splitText(-1)).code === 1, 'DOMException code')
      body.normalize()
      check(text.data === 'abcd', 'normalize')
      check(el.getRootNode() === document && body.compareDocumentPosition(el) === 20, 'order')
      el.setAttribute('data-key', 42)
      check(el.dataset.key === '42', 'DOMString')
      el.classList.add('one', 'two', 'one')
      check(el.className === 'one two' && el.classList.toggle('one', false) === false, 'tokens')
      check(body.children.length === 1 && el.isSameNode(body.children[0]), 'alias')
      check(el.cloneNode().isEqualNode(el), 'clone')
      el.scrollTo(42, 42)
      check(el.scrollLeft === 0 && el.scrollTop === 0, 'empty box cannot scroll')
      el.style.cssText = 'width:40px;height:40px;overflow:auto'
      const overflow = document.createElement('div')
      overflow.style.cssText = 'width:120px;height:120px'
      el.appendChild(overflow)
      el.scrollTo({top: 20, left: 33})
      el.scrollTo({top: 21})
      check(el.scrollLeft === 33 && el.scrollTop === 21, 'dictionary overload')
      el.scrollTo('40', 23, 'ignored')
      check(el.scrollLeft === 40 && el.scrollTop === 23, 'numeric overload')
      const event = new MouseEvent('click', {button:65535, buttons:-1, clientX:3.98, clientY:Infinity})
      check(event.button === -1 && event.buttons === 65535 && event.clientX === 3 && event.clientY === 0, 'integer types')
      const bounds = new DOMRect(4,3,-7,-8)
      check(bounds.left === -3, 'negative rectangle')
      bounds.width = '9'
      check(bounds.right === 13, 'rectangle setter')
      const forwarded = document.createElement('section')
      const sameStyle = forwarded.style
      forwarded.style = 'width: 20px'
      forwarded.classList = 'alpha beta'
      check(forwarded.classList.contains('beta') && sameStyle === forwarded.style && sameStyle.width === '20px', 'PutForwards')
      forwarded.style.setProperty('width', null)
      check(forwarded.style.width === '', 'LegacyNullToEmptyString')
      forwarded.innerHTML = null
      check(forwarded.textContent === '', 'null HTML')
      check(Object.prototype.toString.call(body) === '[object HTMLElement]', 'toStringTag')
      check(Node.prototype.insertBefore.length === 2 && Event.length === 1, 'IDL arity')
      throws('TypeError', () => document.createElement())
      throws('TypeError', () => document.createElement(Symbol()))
      throws('TypeError', () => document.createTextNode.call({}, 'data'))
      throws('TypeError', () => Node.prototype.appendChild.call(Object.create(Node.prototype), el))
      throws('TypeError', () => body.appendChild({}))
      throws('TypeError', () => body.insertBefore(el))
      throws('TypeError', () => new Node())
      throws('TypeError', () => queueMicrotask(null))
      throws('TypeError', () => new Event('x', 2))
      throws('TypeError', () => new Worker('a', {type:'invalid'}))
      throws('InvalidCharacterError', () => document.createElement('a b'))
      throws('InvalidCharacterError', () => el.setAttribute('a b', '1'))
      throws('SyntaxError', () => el.matches('div['))
      throws('NotFoundError', () => body.removeChild(document.createTextNode('')))
      throws('HierarchyRequestError', () => el.appendChild(body))
      throws('NamespaceError', () => document.createElementNS(null, 'a:b'))
      check(document.createElementNS('http://www.w3.org/2000/svg','svg') instanceof SVGElement, 'foreign namespace')
      check(typeof dom === 'undefined' && typeof port === 'undefined' && typeof bind === 'undefined', 'lexical port')
    "#)?;
    vm.collect_garbage()?;
    assert!(vm.eval::<bool>("live === body.childNodes && body.firstChild === el")?);
    expect(&vm, "")
}

#[cfg_attr(test, test)]
pub fn events() -> PortResult<()> {
    let vm = page()?;
    vm.execute(r#"
      const section = document.body.appendChild(document.createElement('section'))
      const item = section.appendChild(document.createElement('button'))
      const event = new CustomEvent('save', { bubbles:true, cancelable:true, detail:{n:4} })
      const signal = new AbortController()
      signal.signal.addEventListener('abort', e => e.stopImmediatePropagation())
      let listener = () => trace.push('removed')
      const options = { get signal(){trace.push('signal'); return signal.signal}, get once(){trace.push('once'); return true},
        get capture(){trace.push('capture'); return false}, get passive(){trace.push('passive'); return false} }
      section.addEventListener('save', listener, options)
      window.addEventListener('save', () => trace.push('window'), true)
      item.addEventListener('save', e => {
        check(e.eventPhase === 2 && !e.isTrusted && e.composedPath()[0]===item && e.detail.n===4, 'at target')
        signal.abort('gone')
        check(signal.signal.aborted && signal.signal.reason === 'gone', 'abort')
        throws('InvalidStateError', () => item.dispatchEvent(e))
        e.preventDefault()
        trace.push('target')
        item.remove()
        queueMicrotask(() => trace.push('job'))
      }, {once:true})
      section.addEventListener('save', {handleEvent(){trace.push('parent')}})
      check(!item.dispatchEvent(event) && event.defaultPrevented && event.currentTarget === null, 'canceled')
      trace.push('return')
      const legacy = document.createEvent('Event')
      throws('InvalidStateError', () => section.dispatchEvent(legacy))
      legacy.initEvent('save')
      section.dispatchEvent(legacy)
      check(legacy.composedPath().length === 0, 'cleared path')
      const target = new EventTarget
      target.addEventListener('x', e => { e.preventDefault(); e.stopImmediatePropagation() }, {passive:true})
      target.addEventListener('x', e => trace.push('blocked'))
      check(target.dispatchEvent(new Event('x', {cancelable:true})), 'passive')
    "#)?;
    expect(
        &vm,
        "capture|once|passive|signal|window|target|parent|return|window|parent|job",
    )
}

#[cfg_attr(test, test)]
pub fn mutations() -> PortResult<()> {
    let vm = page()?;
    vm.execute(
        r#"
      const cssTrace = (() => {
        const element = document.createElement('div')
        const delivered = []
        const observer = new MutationObserver(records => {
          for (const record of records) {
            if (record.type !== 'attributes' || record.target !== element ||
                record.attributeName !== 'style' || record.oldValue !== null) {
              throw Error('unexpected cssText mutation')
            }
            delivered.push('style')
          }
        })
        observer.observe(element, { attributeFilter: ['style'], attributeOldValue: true })
        Promise.resolve().then(() => delivered.push('before'))
        element.style.cssText = 'color: red'
        Promise.resolve().then(() => delivered.push('after'))
        return delivered
      })()
    "#,
    )?;
    assert_eq!(
        vm.eval::<String>("cssTrace.join('|')")?,
        "before|style|after"
    );
    assert!(vm.take_diagnostics().is_empty());
    vm.execute(r#"
      const p = document.body.appendChild(document.createElement('p'))
      const t = p.appendChild(document.createTextNode('a'))
      const log = []
      const observer = new MutationObserver(function(records, self) {
        check(self === observer && this === self, 'callback identity')
        trace.push('records:' + records.length)
        log.push(...records)
        if (log.length === records.length) {
          p.title = 'later'
          queueMicrotask(() => trace.push('observer job'))
        }
      })
      throws('TypeError', () => observer.observe(p, {}))
      throws('TypeError', () => observer.observe(p, {attributes:false,attributeOldValue:true}))
      observer.observe(document.body, {subtree:true, attributeFilter:['title'], attributeOldValue:true, childList:true, characterDataOldValue:true})
      observer.observe(p, {attributes:true, attributeFilter:['title']})
      Promise.resolve().then(() => trace.push('promise'))
      p.title = 'before'
      p.id = 'hidden'
      p.title = 'after'
      queueMicrotask(() => trace.push('queued'))
      t.appendData('b')
      p.removeChild(t)
      t.data = 'detached'
      trace.push('sync')
    "#)?;
    expect(&vm, "sync|promise|records:5|queued|records:1|observer job")?;
    vm.execute(r#"
      check(log.every(record => record instanceof MutationRecord), 'record type')
      check(log[0].oldValue === null && log[1].oldValue === 'before' && log[1].attributeName === 'title', 'attribute old')
      check(log[2].oldValue === 'a' && log[2].target === t, 'text old')
      check(log[3].removedNodes.item(0) === t && log[3].addedNodes.length === 0, 'child removal')
      check(log[4].oldValue === 'ab' && log[5].oldValue === 'after', 'transient')
      t.data = 'ignored'
      p.append('x', 'y')
      const snapshot = observer.takeRecords()
      check(snapshot.length === 1 && snapshot[0].addedNodes.length === 2, 'fragment insertion')
      const previous = p.firstChild
      const next = p.lastChild
      p.replaceChild(t, previous)
      const [replace] = observer.takeRecords()
      check(replace.removedNodes[0] === previous && replace.addedNodes[0] === t && replace.nextSibling === next, 'replace')
      p.textContent = 'new'
      check(observer.takeRecords()[0].removedNodes.length === 2, 'textContent')
      p.title = 'dropped'
      observer.disconnect()
      check(!observer.takeRecords().length, 'disconnect clears records')
    "#)?;
    vm.execute(
        r#"
      const source = document.createElement('article'), dest = document.createElement('section')
      document.body.append(source, dest)
      source.id = 'source'
      dest.id = 'dest'
      source.innerHTML = '<div id=branch><span id=leaf></span></div>'
      const seen = [[],[]]
      for (const [index, root] of [source,dest].entries()) {
        new MutationObserver(rs => seen[index].push(...rs.map(r => r.attributeName ?? r.type)))
          .observe(root, {childList:true, attributes:true, subtree:true})
      }
    "#,
    )?;
    vm.with_document(|doc| {
        let get = |name| doc.get_element_by_id(name)?.ok_or(PortError::NotFound);
        let (source, dest, branch, leaf) =
            (get("source")?, get("dest")?, get("branch")?, get("leaf")?);
        doc.set_attribute(leaf, "before", Some("1"))?;
        doc.remove_child(source, branch)?;
        doc.set_attribute(leaf, "detached", Some("2"))?;
        doc.append_child(dest, branch)?;
        doc.set_attribute(leaf, "after", Some("3"))
    })?;
    vm.microtask_checkpoint()?;
    vm.execute(
        r#"
      check(seen[0].join() === 'before,childList,detached,after', 'source and transient records')
      check(seen[1].join() === 'childList,after', 'no records from before insertion')
      document.getElementById('leaf').title = 'moved'
    "#,
    )?;
    vm.execute("check(seen[0].length === 4 && seen[1].at(-1) === 'title', 'transient expiry')")?;
    expect(&vm, "sync|promise|records:5|queued|records:1|observer job")
}

#[cfg_attr(test, test)]
pub fn streaming() -> PortResult<()> {
    let vm = Rc::new(Vm::new(Document::empty(ID, VP)?)?);
    let mut loader = HtmlLoader::new(vm.clone(), BASE, Some("utf-8"))?;
    vm.execute(r#"
       const trace = []
       let ran = false
       new MutationObserver(records => {
         for (const r of records) {
           if (r.type === 'characterData' && r.target.parentElement?.id === 'stream') trace.push('old:' + r.oldValue)
           if (r.addedNodes[0]?.id === 'stream') trace.push('insert')
         }
       }).observe(document, {subtree:true, childList:true, characterDataOldValue:true})
    "#)?;
    let first = b"<!doctype html><html><body><div id=stream>ab";
    assert_eq!(loader.feed(ID, first, false)?, ParserState::NeedBytes);
    expect(&vm, "insert")?;
    for chunk in ["c", "d"] {
        assert_eq!(
            loader.feed(ID, chunk.as_bytes(), false)?,
            ParserState::NeedBytes
        );
    }
    let ParserState::Suspended(point) = loader.feed(ID,
       b"</div><script>ran=true;trace.push('script')</script><template id=t><b>ok</b></template><svg><circle/></svg>", true)?
    else { panic!("expected scheduler handoff") };
    expect(&vm, "insert|old:ab|old:abc")?;
    assert!(!vm.eval::<bool>("ran")?);
    loader.evaluate_classic(point, &loader.script(point)?.source, BASE)?;
    assert_eq!(loader.resume(point)?, ParserState::Complete);
    expect(&vm, "insert|old:ab|old:abc|script")?;
    drop(loader);
    assert!(vm.eval::<bool>(
        r#"
      document.querySelector('#stream').textContent === 'abcd' &&
      document.querySelector('#t').content.firstChild.textContent === 'ok' &&
      document.querySelector('circle') instanceof SVGElement
    "#
    )?);
    assert!(vm.with_document(|d| Ok(!d.mutations().is_empty()))?);
    vm.execute(
        r##"
        const ns = 'http://www.w3.org/2000/svg'
        for (const root of [document.querySelector('svg'), document.createElementNS(ns, 'svg')]) {
          root.innerHTML = '<circle></circle>'
          if (!(root.firstChild instanceof SVGElement)) throw Error('SVG innerHTML')
          root.firstChild.outerHTML = '<g></g>'
          if (!(root.firstChild instanceof SVGElement)) throw Error('SVG outerHTML')
          root.insertAdjacentHTML('beforeend', '<rect/>')
          if (!(root.lastChild instanceof SVGElement)) throw Error('SVG adjacent fragment')
        }
        const container = document.createElement('div')
        container.innerHTML = '<svg viewBox="0 0 10 10"><use xlink:href="#my-id"></use></svg>'
        const picture = container.firstChild
        const xlink = 'http://www.w3.org/1999/xlink'
        if (picture.getAttribute('viewBox') !== '0 0 10 10' || picture.hasAttribute('viewbox') ||
            !picture.matches('[viewBox]') || picture.firstChild.getAttributeNS(xlink,'href') !== '#my-id' ||
            !container.innerHTML.includes('xlink:href="#my-id"') || !picture.outerHTML.includes('viewBox="0 0 10 10"'))
          throw Error('parsed SVG attribute case and namespace')
        picture.setAttribute('viewBox', '0 0 3 4')
        if (picture.getAttribute('viewBox') !== '0 0 3 4' || picture.getAttributeNames().length !== 1)
          throw Error('foreign attribute replacement')
        const observer = new MutationObserver(()=>{})
        observer.observe(picture, {attributes:true, attributeOldValue:true})
        picture.setAttributeNS('urn:a','x','A')
        picture.setAttributeNS('urn:b','x','B')
        picture.setAttributeNS(null,'x','C')
        const duplicate = picture.cloneNode(true)
        if (!duplicate.isEqualNode(picture) || duplicate.getAttributeNS('urn:a','x') !== 'A' ||
            duplicate.getAttributeNS('urn:b','x') !== 'B' || duplicate.getAttributeNS(null,'x') !== 'C' ||
            duplicate.getAttribute('x') !== 'A' || !duplicate.outerHTML.includes(' x="A" x="B" x="C"'))
          throw Error('namespace-specific attribute identity')
        picture.removeAttributeNS('urn:a','x')
        if (picture.isEqualNode(duplicate) || picture.hasAttributeNS('urn:a','x') ||
            picture.getAttributeNS('urn:b','x') !== 'B' || picture.getAttribute('x') !== 'B')
          throw Error('independent namespace removal')
        const records = observer.takeRecords()
        if (records.length !== 4 || records[3].attributeNamespace !== 'urn:a' ||
            records[3].attributeName !== 'x' || records[3].oldValue !== 'A')
          throw Error('namespace-aware attribute observation')
        picture.removeAttribute('x')
        if (picture.hasAttributeNS('urn:b','x') || picture.getAttribute('x') !== 'C')
          throw Error('plain name removal must remove only the first match')
        picture.setAttributeNS('urn:a','p:test','value')
        if (picture.getAttribute('p:test') !== 'value' || picture.getAttributeNS('urn:a','test') !== 'value' ||
            !picture.matches('[*|test]')) throw Error('prefixed attribute and wildcard selector')
        const gradient = document.createElementNS(ns, 'linearGradient')
        document.querySelector('svg').appendChild(gradient)
        if (gradient.nodeName !== 'linearGradient' || gradient.tagName !== 'linearGradient' ||
            gradient.localName !== 'linearGradient' || !gradient.matches('linearGradient') ||
            gradient.matches('lineargradient') || document.querySelector('linearGradient') !== gradient ||
            !gradient.cloneNode().matches('linearGradient')) throw Error('SVG case-sensitive local name')
        const prefixed = document.createElementNS(ns, 'v:foreignObject').cloneNode()
        if (prefixed.nodeName !== 'v:foreignObject' || prefixed.localName !== 'foreignObject' ||
            prefixed.prefix !== 'v' || !prefixed.matches('foreignObject')) throw Error('SVG qualified name')
        const foreign = document.createElementNS(ns,'foreignObject')
        foreign.innerHTML = '<p>html</p>'
        if (!(foreign.firstChild instanceof HTMLElement)) throw Error('HTML integration point')
    "##,
    )?;
    let nested = Rc::new(Vm::new(Document::empty(NEXT, VP)?)?);
    let mut nested_loader = HtmlLoader::new(nested.clone(), BASE, Some("utf-8"))?;
    nested_loader.load_local(
        br#"<!doctype html><script id=outer>
        const trace = [document.currentScript.id]
        document.write('<script id=inner>trace.push(document.currentScript.id)<\/script>')
        trace.push(document.currentScript.id)
        queueMicrotask(() => trace.push(String(document.currentScript)))
      </script>"#,
    )?;
    expect(&nested, "outer|inner|outer|null")?;
    Ok(())
}

#[cfg_attr(test, test)]
pub fn scheduling() -> PortResult<()> {
    let vm = Rc::new(page()?);
    vm.execute(r#"
      function log(value) {trace.push(value);Promise.resolve().then(() => trace.push(value+' job'))}
      const channel = new MessageChannel()
      channel.port1.onmessage = e => {
        check(e.data.box instanceof Number && e.data.box.valueOf()===7 && e.data.alias===e.data.box,'boxed port')
        log(e.data.msg)
      }
      const payload = {msg:'posted'}
      payload.box = payload.alias = new Number(7)
      channel.port2.postMessage(payload)
      payload.msg = 'changed'
      const canceled = setTimeout(() => trace.push('wrong'), 0)
      clearInterval(canceled)
      setTimeout(log, 5, 'timer')
      let ticks = 0
      const interval = setInterval(() => { trace.push('tick'); if (++ticks === 2) clearTimeout(interval) }, 3)
      requestAnimationFrame(t => {
        log('frame '+t)
        queueMicrotask(() => cancelAnimationFrame(removed))
        requestAnimationFrame(t => trace.push('later '+t))
      })
      const removed = requestAnimationFrame(() => trace.push('wrong'))
      requestAnimationFrame(t => trace.push('second '+performance.now()))
      Promise.resolve().then(() => { trace.push('A'); queueMicrotask(() => trace.push('C')) })
      queueMicrotask(() => trace.push('B'))
      trace.push('sync')
    "#)?;
    expect(&vm, "sync|A|B|C")?;
    assert_eq!(vm.next_timer_ns()?, Some(3_000_000));
    assert_eq!(vm.run_tasks(0)?, 1);
    assert_eq!(vm.run_tasks(3_000_000)?, 1);
    assert_eq!(vm.run_tasks(6_000_000)?, 2);
    assert_eq!(vm.next_timer_ns()?, None);
    assert_eq!(vm.animation_frame(16_000_000)?, 2);
    assert_eq!(vm.animation_frame(32_000_000)?, 1);
    assert_eq!(vm.animation_frame(1), Err(PortError::Invalid));
    expect(
        &vm,
        "sync|A|B|C|posted|posted job|tick|timer|timer job|tick|frame 16|frame 16 job|second 16|later 32",
    )?;
    vm.execute(r#"
      trace.length = 0
      document.addEventListener('readystatechange', e => trace.push(document.readyState + ':' + e.isTrusted))
      document.addEventListener('DOMContentLoaded', () => trace.push('ready'))
      window.onload = () => trace.push('loaded')
      document.body.addEventListener('resource', () => trace.push('node'))
    "#)?;
    assert!(vm.set_ready_state(ReadyState::Interactive)?);
    assert!(!vm.set_ready_state(ReadyState::Interactive)?);
    vm.dispatch_web_event(WebTarget::Document, "DOMContentLoaded")?;
    vm.dispatch_web_event(WebTarget::Node(1), "resource")?;
    vm.set_ready_state(ReadyState::Complete)?;
    assert!(!vm.set_ready_state(ReadyState::Loading)?);
    vm.dispatch_web_event(WebTarget::Window, "load")?;
    expect(&vm, "interactive:true|ready|node|complete:true|loaded")?;
    let mut executor = Execution::new(vm.clone());
    assert_eq!(executor.microtasks(NEXT), Err(PortError::Stale));
    assert_eq!(executor.frame(NEXT, 0), Err(PortError::Stale));
    executor.close(NEXT);
    vm.execute("setTimeout(() => { throw Error('stale') }, 0)")?;
    executor.close(ID);
    assert_eq!(vm.run_tasks(33_000_000), Err(PortError::Closed));
    Ok(())
}

#[cfg_attr(test, test)]
pub fn modules() -> PortResult<()> {
    let vm = Rc::new(page()?);
    let mut executor = Execution::new(vm.clone());
    vm.register_module(
        "https://fixture.test/app/lib/a.js",
        "import {read} from './b.js'; trace.push('a'); export const a=2; export const value=read()",
    )?;
    vm.register_module(
        "https://fixture.test/app/lib/b.js",
        "import {a} from './a.js'; trace.push('b'); export function read(){ return a+3 }",
    )?;
    vm.map_import("lib/", "https://fixture.test/app/lib/")?;
    vm.map_import("alias", "https://fixture.test/app/lib/a.js")?;
    assert_eq!(
        executor.resolve_module(BASE, "./lib/../lib/a.js")?,
        "https://fixture.test/app/lib/a.js"
    );
    assert_eq!(
        executor.resolve_module(BASE, "lib/../private"),
        Err(PortError::Denied)
    );
    assert_eq!(
        executor.resolve_module(BASE, "file:///tmp/private"),
        Err(PortError::Denied)
    );
    let entry = "https://fixture.test/app/main.js";
    let source = r#"
      import * as first from 'alias'
      import * as second from 'lib/a.js'
      if(first !== second || first.value !== 5 || document.currentScript !== null) throw Error('module identity')
      trace.push(import.meta.url)
      const dynamic = await import('./lib/a.js')
      if(first !== dynamic) throw Error('module duplication')
      trace.push('dynamic')
      await new Promise(resolve => setTimeout(resolve, 5))
      trace.push('resumed')
    "#;
    let script = Script {
        document: ID,
        node: 0,
        source: source.into(),
        base: entry.into(),
        module: true,
        queue: Queue::Deferred,
    };
    let first = executor.execute(script.clone())?;
    let Evaluation::Awaiting(ticket) = first else {
        panic!("expected pending evaluation, got {first:?}")
    };
    assert_eq!(vm.poll_module(ticket)?, first);
    let replacement = Vm::new(Document::new(NEXT, VP)?)?;
    let next = replacement.execute_module(entry, "await new Promise(()=>{})")?;
    assert!(matches!(next, Evaluation::Awaiting(id) if id != ticket));
    assert_eq!(replacement.poll_module(ticket), Err(PortError::Stale));
    drop(replacement);
    expect(&vm, "b|a|https://fixture.test/app/main.js|dynamic")?;
    vm.run_tasks(5_000_000)?;
    assert_eq!(vm.poll_module(ticket)?, Evaluation::Complete);
    assert_eq!(vm.poll_module(ticket), Err(PortError::Stale));
    assert_eq!(executor.execute(script.clone())?, Evaluation::Complete);
    assert_eq!(
        vm.register_module(entry, "throw 1"),
        Err(PortError::Incompatible)
    );
    vm.eval_at::<()>(
        "import('./lib/a.js').then(m=>trace.push('again '+m.value))",
        BASE,
    )?;
    vm.eval_at::<()>(
        "import('./missing.js').catch(e=>trace.push('unavailable'))",
        BASE,
    )?;
    vm.eval_at::<()>(
        "import('file:///tmp/private').catch(e=>trace.push('denied'))",
        BASE,
    )?;
    expect(
        &vm,
        "b|a|https://fixture.test/app/main.js|dynamic|resumed|again 5|unavailable|denied",
    )?;
    assert!(
        matches!(vm.execute_module("https://fixture.test/bad.js","throw Error('evaluation')")?, Evaluation::Exception(e) if e.contains("evaluation"))
    );
    assert!(matches!(
        vm.execute_module("https://fixture.test/broken.js", "import {")?,
        Evaluation::Exception(_)
    ));
    let node = vm.with_document(|d| d.create_element("script"))?;
    let classic = Script {
        node, document: ID, source: "check(document.currentScript.localName==='script', 'script identity'); throw Error('classic')".into(),
        base: BASE.into(), module: false, queue: Queue::Async,
    };
    assert!(
        matches!(executor.execute(classic)?, Evaluation::Exception(e) if e.contains("classic"))
    );
    assert!(vm.eval::<bool>("document.currentScript === null")?);
    assert_eq!(
        executor.execute(Script {
            document: NEXT,
            ..script
        }),
        Err(PortError::Stale)
    );
    Ok(())
}

#[cfg_attr(test, test)]
pub fn workers() -> PortResult<()> {
    let mut vm = page()?;
    assert_eq!(
        vm.register_worker("https://other.test/x.js", ""),
        Err(PortError::Denied)
    );
    vm.register_worker("https://fixture.test/app/process.js", r#"
      if (typeof window !== 'undefined' || typeof document !== 'undefined' ||
          typeof port !== 'undefined' || typeof __dp_domport_haptics_v1_m1 !== 'undefined') throw Error('grant leak')
      self.onmessage = event => {
        if (event.data.self !== event.data) throw Error('lost reference')
        if (!(event.data.box instanceof Boolean) || !event.data.box.valueOf()) throw Error('boxed input')
        event.data.bytes[0] += 1
        queueMicrotask(() => postMessage([event.data.bytes, event.data.map.get('hello'), name, event.data.box]))
      }
    "#)?;
    vm.register_module("https://fixture.test/app/value.js", "export const n = 6")?;
    vm.register_worker(
        "https://fixture.test/app/module.js",
        "import {n} from './value.js'; addEventListener('message', e=>postMessage(e.data*n))",
    )?;
    vm.register_worker(
        "https://fixture.test/app/throw.js",
        "throw Error('worker exception')",
    )?;
    vm.register_worker(
        "https://fixture.test/app/listeners.js",
        r#"
      self.onmessage = e => { if (e.data === 1) { Object.freeze(e); throw Error('first exception') } }
      addEventListener('message', () => { throw Error('second exception') }, {once:true})
      addEventListener('message', e => { if (e.data === 2) throw Error('handled inside') })
      self.onerror = message => message.includes('handled inside')
      addEventListener('message', e => postMessage(e.data + 40))
    "#,
    )?;
    vm.register_worker("https://fixture.test/app/spin.js", "for(;;){}")?;
    vm.execute(r#"
      throws('SecurityError', () => new Worker('https://other.test/process.js'))
      throws('SecurityError', () => new Worker('./missing.js'))
      throws('SecurityError', () => new Worker('./value.js'))
      throws('DataCloneError', () => structuredClone({ bad: document.body }))
      throws('DataCloneError', () => structuredClone(() => 1))
      const worker = new Worker('./process.js', {name:'copy'})
      const input = { bytes:new Uint8Array([41]), map:new Map([['hello','world']]) }
      input.self = input
      input.box = new Boolean(true)
      worker.onmessage = e => {
        check(e.data[0] instanceof Uint8Array && e.data[0][0] === 42 && input.bytes[0] === 3, 'copy')
        check(e.data[3] instanceof Boolean && e.data[3].valueOf()===true,'boxed worker round trip')
        trace.push(e.data[1]+' '+e.data[2])
        worker.terminate()
      }
      let getterReads=0
      Object.defineProperty(input,'extra',{enumerable:true,get(){return ++getterReads}})
      worker.postMessage(input)
      check(getterReads===1,'worker accesses a property once')
      input.bytes[0] = 3
      const moduleWorker = new Worker('./module.js', {type:'module'})
      moduleWorker.addEventListener('message', e => { trace.push('module '+e.data); moduleWorker.terminate() })
      moduleWorker.postMessage(7)
      const failed = new Worker('./throw.js')
      failed.onerror = e => { e.preventDefault(); check(e.message.includes('worker exception'), 'worker error'); trace.push('error') }
      const stale = new Worker('./module.js', {type:'module'})
      stale.onmessage = () => trace.push('stale')
      stale.postMessage(10)
      stale.terminate()
      stale.terminate()
      const resilient = new Worker('./listeners.js')
      const replies = []
      resilient.onerror = e => {
        e.preventDefault()
        replies.push(e.message.includes('first exception') ? 1 : e.message.includes('second exception') ? 2 : -1)
      }
      resilient.onmessage = e => {
        replies.push(e.data)
        if (e.data === 42) {
          trace.push('survived ' + replies.join(','))
          resilient.terminate()
        }
      }
      resilient.postMessage(1)
      resilient.postMessage(2)
      const busy = new Worker('./spin.js')
      check(trace.length === 0, 'asynchronous boundary')
    "#)?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        vm.run_tasks(start.elapsed().as_nanos() as u64)?;
        if vm.eval::<bool>("trace.length >= 4")? {
            break;
        }
        std::thread::yield_now();
    }
    vm.execute("trace.sort()")?;
    expect(&vm, "error|module 42|survived 1,2,41,42|world copy")?;
    vm.close();
    assert_eq!(vm.run_tasks(u64::MAX), Err(PortError::Closed));
    Ok(())
}

#[cfg_attr(test, test)]
pub fn framework() -> PortResult<()> {
    let vm = page()?;
    vm.execute(r#"
      const head = document.head
      const sheet = document.createElement('style')
      sheet.textContent = '.container > .card { --delta: 2px; width: 150px } .card.active { width: 230px }'
      head.append(sheet)
      document.body.innerHTML = '<main class="container"><button class="card" data-key="go">Go</button></main>'
      const root = document.querySelector('main')
      const before = root.querySelectorAll('.card')
      const live = root.getElementsByClassName('card')
      const button = before.item(0)
      const computed = getComputedStyle(button)
      check(computed.width === '150px' && computed.getPropertyValue('--delta') === '2px', 'cascade')
      check(button.offsetWidth === 150 && button.getBoundingClientRect() instanceof DOMRect, 'initial geometry')
      check(button.outerHTML.includes('data-key="go"'), 'serialization')
      check(button.closest('main') === root && button.matches('.card'), 'selectors')
      const next = document.createElement('template')
      next.innerHTML = '<button class="card">Next</button><i hidden></i><script>trace.push("inert")</script>'
      root.append(next.content.cloneNode(true))
      check(live.length === 2 && before.length === 1 && root.children.length === 4, 'static vs live')
      const box = document.createElement('input')
      box.value = 'abcd'
      root.prepend(box)
      box.focus()
      box.setSelectionRange(1,3)
      check(document.activeElement === box && box.selectionStart === 1 && box.selectionEnd === 3, 'focus')
      const observer = new MutationObserver(records => trace.push('commit ' + records.map(r=>r.attributeName).join(',')))
      observer.observe(root, {subtree:true, attributes:true})
      root.addEventListener('click', event => {
        const target = event.target.closest('[data-key]')
        if (!target) return
        target.classList.add('active')
        check(computed.width === '230px' && target.offsetWidth === 230, 'same-turn style')
        target.style.setProperty('width','210px','important')
        check(target.style.getPropertyPriority('width') === 'important', 'priority')
        target.style.width = '198px'
        trace.push('measure ' + target.offsetWidth)
        requestAnimationFrame(() => trace.push('frame ' + target.getBoundingClientRect().width))
      })
      button.click()
      check(button.style === button.style && button.style instanceof CSSStyleDeclaration, 'style identity')
      throws('NoModificationAllowedError', () => { computed.width = '1px' })
    "#)?;
    vm.animation_frame(17_000_000)?;
    expect(&vm, "measure 198|commit class,style,style|frame 198")?;
    vm.with_document(|doc| {
        let batch = doc.flush()?.unwrap();
        let button = doc
            .query_selector(doc.document_node(), ".card.active")?
            .unwrap();
        assert!(
            batch
                .ops
                .iter()
                .any(|op| matches!(op, MountOp::Create { id, initial, .. }
            if *id == button && initial.frame.is_some_and(|f| f.width == 198.)))
        );
        Ok(())
    })
}

#[test]
fn xml_detached_document_range_and_shadow_boundaries() -> PortResult<()> {
    let vm = page()?;
    vm.execute(r#"
      const parsed = new DOMParser().parseFromString(
        '<!DOCTYPE html><Root xmlns="urn:x" xmlns:q="urn:q"><q:Name id="v">one</q:Name></Root>', 'text/xml')
      check(parsed instanceof XMLDocument && parsed.defaultView === null, 'inert XML ownership')
      throws('InvalidCharacterError', () => parsed.createElement('1invalid'))
      check(parsed.doctype.name === 'html' && parsed.documentElement.tagName === 'Root', 'XML case')
      const word = parsed.getElementById('v')
      check(word.ownerDocument === parsed && word.prefix === 'q' && word.namespaceURI === 'urn:q', 'XML namespace')
      check(word.tagName === 'q:Name' && word.textContent === 'one', 'XML text')
      const isolated = parsed.cloneNode(true)
      check(isolated !== parsed && isolated.doctype.parentNode === isolated, 'cloned doctype')
      check(isolated.getElementById('v').ownerDocument === isolated, 'cloned owner')
      const invalid = new DOMParser().parseFromString('<!DOCTYPE x SYSTEM "a"><x/>', 'text/xml')
      check(invalid.documentElement.localName === 'parsererror', 'DTD blocked')
      const range = parsed.createRange()
      range.setStart(word.firstChild, 1)
      range.setEnd(word.firstChild, 3)
      check(range.extractContents().textContent === 'ne' && word.textContent === 'o', 'range split')
      const host = document.createElement('div')
      host.style.cssText = 'width:57px;height:40px'
      document.body.appendChild(host)
      const selected = new Range()
      selected.selectNode(host)
      check(selected.getClientRects().item(0).width === 57 && selected.getBoundingClientRect().height === 40, 'selected range geometry')
      const shadow = host.attachShadow({mode:'closed'})
      const child = shadow.appendChild(document.createElement('span'))
      throws('HierarchyRequestError', () => child.appendChild(host))
      check(host.shadowRoot === null && shadow.host === host, 'closed shadow root')
      let clicks = 0
      host.addEventListener('notify', () => clicks++)
      child.dispatchEvent(new Event('notify',{bubbles:true}))
      child.dispatchEvent(new Event('notify',{bubbles:true,composed:true}))
      check(clicks === 1, 'composed boundary')
    "#)
}

#[test]
fn handler_replacement_keeps_its_original_listener_position() -> PortResult<()> {
    let vm = page()?;
    vm.execute(
        r#"
      const el = document.createElement('button')
      el.onclick = () => trace.push('old')
      el.addEventListener('click', () => trace.push('listener'))
      el.onclick = () => {trace.push('new'); return false}
      check(!el.dispatchEvent(new Event('click',{cancelable:true})), 'return false')
      el.onclick = null
      el.onclick = () => trace.push('after')
      el.dispatchEvent(new Event('click'))
    "#,
    )?;
    expect(&vm, "new|listener|listener|after")
}

#[test]
fn detached_wrappers_release_captured_listeners_but_reachable_trees_keep_identity() -> PortResult<()>
{
    let vm = page()?;
    assert_eq!(vm.eval::<String>("typeof WeakRef")?, "function");
    vm.execute(
        r#"
      const references = []
      const controller = new AbortController()
      function discard(inserted, cycle) {
        const el = document.createElement('button')
        if (inserted) document.body.appendChild(el)
        const payload = { data: 'content' }
        const callback = cycle ? () => [el,payload] : () => payload
        if (cycle) el.addEventListener('click', callback, {signal: controller.signal})
        else el.onclick = callback
        references.push(new WeakRef(el), new WeakRef(callback), new WeakRef(payload))
        if (inserted) el.remove()
      }
      for (let i = 0; i < 16; ++i) discard(i % 2, i & 2)
      function kept(root, label) {
        const el = root.appendChild(document.createElement('button'))
        el.saved = label
        el.addEventListener('click', () => trace.push(label))
      }
      kept(document.body, 'mounted')
      const retained = document.createElement('aside')
      kept(retained, 'retained')
      let descendant
      {
        const holder = document.createElement('article')
        holder.saved = 'visible-through-child'
        descendant = holder.appendChild(document.createElement('em'))
      }
    "#,
    )?;
    vm.collect_garbage()?;
    vm.collect_garbage()?;
    assert_eq!(
        vm.eval::<i32>("references.filter(ref => ref.deref() !== undefined).length")?,
        0
    );
    vm.execute(
        r#"
      for (const [root,label] of [[document.body,'mounted'],[retained,'retained']]) {
        check(root.firstChild.saved === label, 'expando ' + label)
        root.firstChild.dispatchEvent(new Event('click'))
      }
      check(descendant.parentNode.saved === 'visible-through-child', 'parent retention')
      controller.abort()
    "#,
    )?;
    expect(&vm, "mounted|retained")
}

#[test]
fn detached_wrappers_retire_the_native_registration_after_collection() -> PortResult<()> {
    let vm = page()?;
    vm.execute(
        r#"
      (() => {
        const el = document.body.appendChild(document.createElement('em'))
        el.id = 'temporary'
        el.addEventListener('click', () => el.remove())
      })()
    "#,
    )?;
    vm.collect_garbage()?;
    let id = vm
        .with_document(|doc| doc.get_element_by_id("temporary"))?
        .unwrap();
    let listeners = || vm.with_document(|doc| Ok(doc.event_path(id, "click")?.listeners.len()));
    assert_eq!(listeners()?, 1);
    vm.execute("document.getElementById('temporary').remove()")?;
    vm.collect_garbage()?;
    vm.execute("void 0")?;
    assert_eq!(listeners()?, 0);
    Ok(())
}

#[test]
fn removed_wrappers_live_for_the_record_and_retire_after_delivery() -> PortResult<()> {
    let vm = page()?;
    vm.execute(
        r#"
        const refs = []
        const delivered = []
        function observeRemoval(batched) {
          const host = document.createElement('div')
          host.appendChild(document.createTextNode('same')).note = batched ? 'batch' : 'direct'
          refs.push(new WeakRef(host.firstChild))
          const observer = new MutationObserver(records => {
            delivered.push(...records)
            observer.disconnect()
          })
          observer.observe(host, {childList:true})
          if (batched) host.replaceChildren('same')
          else host.textContent = 'same'
        }
        observeRemoval(false)
        observeRemoval(true)
    "#,
    )?;
    vm.collect_garbage()?;
    vm.execute(
        r#"
        for (const [i, r] of delivered.entries()) {
          const old = r.removedNodes[0]
          trace.push(String(old.note), String(old === refs[i].deref()))
          check(!old.parentNode && old !== r.addedNodes[0], 'removed child identity')
        }
        delivered.length = 0
    "#,
    )?;
    expect(&vm, "direct|true|batch|true")?;
    vm.collect_garbage()?;
    vm.collect_garbage()?;
    assert!(vm.eval::<bool>("refs.every(ref => ref.deref() === undefined)")?);
    Ok(())
}
