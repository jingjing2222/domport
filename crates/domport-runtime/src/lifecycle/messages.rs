//! Window proxies never export a JS object across runtimes. postMessage
//! uses structured clone. Same-origin node reads use a checked live ID.
#[path = "linked.rs"]
mod linked;
use super::*;
use crate::{
    bindings::bridge,
    policy::{Reservation, Resource as Charge, network_url},
    web::Packet,
};
use rquickjs::{Ctx, Function, Value};
use std::rc::Weak;

// A WindowProxy names a browsing context, not the current document. The
// slot survives navigation, but neither it nor a queued reply owns a realm.
#[derive(Default)]
struct WindowSlot(RefCell<Weak<Endpoint>>);
impl WindowSlot {
    fn active(&self) -> Option<Rc<Endpoint>> {
        self.0
            .borrow()
            .upgrade()
            .filter(|peer| peer.policy.require_live().is_ok())
    }
}
struct Message {
    source: Rc<WindowSlot>,
    origin: String,
    packet: Packet,
    _charge: Reservation,
}
pub(super) struct Endpoint {
    policy: DocumentPolicy,
    parent: Option<(NodeId, Weak<Self>)>,
    children: RefCell<BTreeMap<NodeId, Rc<WindowSlot>>>,
    slot: Rc<WindowSlot>,
    aliases: RefCell<BTreeMap<i32, Weak<WindowSlot>>>,
    next_alias: Cell<i32>,
    inbox: RefCell<VecDeque<Message>>,
    pub(super) stopped: Cell<bool>,
    vm: RefCell<Weak<Vm<Document>>>,
    url: RefCell<String>,
}
impl Endpoint {
    pub fn new(policy: DocumentPolicy, parent: Option<(NodeId, Weak<Self>)>) -> Rc<Self> {
        let slot = parent
            .as_ref()
            .and_then(|(node, owner)| owner.upgrade()?.children.borrow().get(node).cloned())
            .unwrap_or_default();
        let endpoint = Rc::new(Self {
            policy,
            parent,
            children: Default::default(),
            slot,
            aliases: Default::default(),
            next_alias: Cell::new(-3),
            inbox: Default::default(),
            stopped: Default::default(),
            vm: Default::default(),
            url: Default::default(),
        });
        if endpoint.parent.is_none() {
            endpoint.publish();
        }
        endpoint
    }
    // Do not redirect replies during a provisional or failed navigation.
    pub fn publish(self: &Rc<Self>) {
        self.slot.0.replace(Rc::downgrade(self));
        if let Some((node, owner)) = &self.parent
            && let Some(owner) = owner.upgrade()
        {
            owner.children.borrow_mut().insert(*node, self.slot.clone());
        }
    }
    pub fn retain_children(&self, owners: &[NodeId]) {
        // An attribute change can retire a document before its replacement
        // loads. Only removal of the owner discards the browsing context.
        let live: std::collections::BTreeSet<_> = owners.iter().copied().collect();
        self.children.borrow_mut().retain(|node, slot| {
            if live.contains(node) {
                return true;
            }
            slot.0.replace(Weak::new());
            false
        });
    }
    fn parent(&self) -> Option<Rc<Self>> {
        self.parent.as_ref()?.1.upgrade()
    }
    fn peer(self: &Rc<Self>, key: i64) -> Option<Rc<Self>> {
        match key {
            0 => Some(self.clone()),
            -1 => self.parent(),
            -2 => {
                let mut top = self.clone();
                while let Some(ancestor) = top.parent() {
                    top = ancestor
                }
                Some(top)
            }
            id if id > 0 => self.children.borrow().get(&(id as u64))?.active(),
            id => self
                .aliases
                .borrow()
                .get(&i32::try_from(id).ok()?)?
                .upgrade()?
                .active(),
        }
    }
    fn source_key(self: &Rc<Self>, source: &Rc<WindowSlot>) -> PortResult<(i64, Vec<i32>)> {
        if Rc::ptr_eq(&self.slot, source) {
            return Ok((0, vec![]));
        }
        if self.parent().is_some_and(|p| Rc::ptr_eq(&p.slot, source)) {
            return Ok((-1, vec![]));
        }
        if self.peer(-2).is_some_and(|p| Rc::ptr_eq(&p.slot, source)) {
            return Ok((-2, vec![]));
        }
        if let Some(peer) = source.active()
            && let Some((node, parent)) = &peer.parent
            && parent.ptr_eq(&Rc::downgrade(self))
        {
            return Ok((*node as i64, vec![]));
        }
        let mut aliases = self.aliases.borrow_mut();
        let mut retired = vec![];
        let mut found = None;
        let weak = Rc::downgrade(source);
        aliases.retain(|&key, slot| {
            if slot.strong_count() == 0 {
                retired.push(key);
                return false;
            }
            if slot.ptr_eq(&weak) {
                found = Some(key);
            }
            true
        });
        let key = match found {
            Some(key) => key,
            None => {
                // A script can hold a closed proxy forever. Never reuse its key.
                let key = self.next_alias.get();
                self.next_alias
                    .set(key.checked_sub(1).ok_or(PortError::Quota)?);
                aliases.insert(key, weak);
                key
            }
        };
        Ok((i64::from(key), retired))
    }
    fn send(self: &Rc<Self>, key: i64, target: &str, packet: Packet) -> PortResult<()> {
        self.policy.require_live()?;
        let Some(recipient) = self
            .peer(key)
            .filter(|peer| peer.policy.require_live().is_ok())
        else {
            return Ok(());
        };
        let origin = &recipient.policy.principal().origin;
        let accept = match target {
            "*" => true,
            "/" => {
                Rc::ptr_eq(self, &recipient)
                    || (origin != "null" && origin == &self.policy.principal().origin)
            }
            _ => {
                network_url(target)
                    .map_err(|_| PortError::Syntax)?
                    .origin()
                    .ascii_serialization()
                    == *origin
            }
        };
        if accept {
            let mut inbox = recipient.inbox.borrow_mut();
            if inbox.len() >= 128 {
                return Err(PortError::Quota);
            }
            let charge = self
                .policy
                .budget()
                .reserve(Charge::ResponseBytes, packet.len() as u64)?;
            inbox.push_back(Message {
                source: self.slot.clone(),
                origin: self.policy.principal().origin.clone(),
                packet,
                _charge: charge,
            })
        }
        Ok(())
    }
    pub fn install(self: &Rc<Self>, vm: &Rc<Vm<Document>>, owner: &Rc<Realm>) -> PortResult<()> {
        let endpoint = Rc::downgrade(self);
        let handle = Rc::downgrade(vm);
        let child = self.parent.is_some();
        let parent_is_top = self.parent().is_none_or(|p| p.parent.is_none());
        let origin = &self.policy.principal().origin;
        vm.turn(|ctx| {
            let post = Function::new(
                ctx.clone(),
                move |cx: Ctx<'_>, key: i64, target: String, value: Value<'_>| {
                    let packet = Packet::encode(value)?;
                    bridge(
                        &cx,
                        endpoint
                            .upgrade()
                            .ok_or(PortError::Stale)
                            .and_then(|owner| owner.send(key, &target, packet)),
                    )
                },
            )?;
            let routes = Rc::downgrade(self);
            let closed = Function::new(ctx.clone(), move |key: i64| {
                routes
                    .upgrade()
                    .and_then(|endpoint| endpoint.peer(key))
                    .is_none()
            })?;
            let sheet = Function::new(ctx.clone(), move |cx: Ctx<'_>, node: NodeId| {
                bridge(
                    &cx,
                    handle.upgrade().ok_or(PortError::Closed).and_then(|vm| {
                        vm.with_document(|doc| {
                            let id = domport_core::style::SheetId::Element(node);
                            Ok(doc.styles()?.sheet_ids().any(|entry| entry == id))
                        })
                    }),
                )
            })?;
            let page = Rc::downgrade(owner);
            let document = Rc::downgrade(vm);
            let allowed = Function::new(
                ctx.clone(),
                move |node: NodeId, name: String, source: String| {
                    let Some(page) = page.upgrade().filter(|p| p.scripting && !p.retired.get())
                    else {
                        return false;
                    };
                    let pinned = page.policy.realm() == crate::policy::Realm::Installed;
                    if pinned
                        && !document.upgrade().is_some_and(|vm| {
                            vm.with_document(|doc| Ok(doc.response_handler(node, &name, &source)))
                                .unwrap_or(false)
                        })
                    {
                        return false;
                    }
                    page.client
                        .check_inline("script-attr", "", &source, false, pinned)
                        .is_ok()
                },
            )?;
            let linked = self.connect(ctx, vm, &owner.url)?;
            let owner = Rc::downgrade(owner);
            let nested = Function::new(ctx.clone(), move |source: String, nonce: String| {
                owner.upgrade().is_some_and(|page| {
                    page.scripting
                        && !page.retired.get()
                        && page.policy.realm() == crate::policy::Realm::Web
                        && page
                            .client
                            .check_inline("script", &nonce, &source, false, true)
                            .is_ok()
                })
            })?;
            web::call(
                ctx,
                "setupPage",
                (
                    post,
                    child,
                    parent_is_top,
                    origin.as_str(),
                    vec![sheet, allowed, nested, linked, closed],
                ),
            )
        })
    }
    pub fn deliver(self: &Rc<Self>, vm: &Vm<Document>) -> PortResult<bool> {
        let Some(message) = self.inbox.borrow_mut().pop_front() else {
            return Ok(false);
        };
        let (key, retired) = self.source_key(&message.source)?;
        vm.turn(|ctx| {
            web::call::<()>(
                ctx,
                "receiveMessage",
                (
                    key,
                    message.origin.as_str(),
                    message.packet.decode(ctx)?,
                    retired,
                ),
            )
        })?;
        Ok(true)
    }
}
