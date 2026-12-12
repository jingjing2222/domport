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

struct Message {
    source: Weak<Endpoint>,
    packet: Packet,
    _charge: Reservation,
}
pub(super) struct Endpoint {
    policy: DocumentPolicy,
    parent: Option<(NodeId, Weak<Self>)>,
    children: RefCell<BTreeMap<NodeId, Weak<Self>>>,
    inbox: RefCell<VecDeque<Message>>,
    pub(super) stopped: Cell<bool>,
    vm: RefCell<Weak<Vm<Document>>>,
    url: RefCell<String>,
}
impl Endpoint {
    pub fn new(policy: DocumentPolicy, parent: Option<(NodeId, Weak<Self>)>) -> Rc<Self> {
        let endpoint = Rc::new(Self {
            policy,
            parent,
            children: Default::default(),
            inbox: Default::default(),
            stopped: Default::default(),
            vm: Default::default(),
            url: Default::default(),
        });
        if let Some((node, peer)) = &endpoint.parent
            && let Some(peer) = peer.upgrade()
        {
            peer.children
                .borrow_mut()
                .insert(*node, Rc::downgrade(&endpoint));
        }
        endpoint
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
            id if id > 0 => self.children.borrow().get(&(id as u64))?.upgrade(),
            _ => None,
        }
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
                source: Rc::downgrade(self),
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
                    vec![sheet, allowed, nested, linked],
                ),
            )
        })
    }
    pub fn deliver(self: &Rc<Self>, vm: &Vm<Document>) -> PortResult<bool> {
        let Some(message) = self.inbox.borrow_mut().pop_front() else {
            return Ok(false);
        };
        let Some(source) = message
            .source
            .upgrade()
            .filter(|s| s.policy.require_live().is_ok())
        else {
            return Ok(true);
        };
        let key = if Rc::ptr_eq(self, &source) {
            0
        } else if self.parent().is_some_and(|p| Rc::ptr_eq(&p, &source)) {
            -1
        } else if let Some((node, parent)) = &source.parent
            && parent.ptr_eq(&Rc::downgrade(self))
        {
            *node as i64
        } else {
            -3
        }; // non-immediate descendant, still opaque
        let origin = &source.policy.principal().origin;
        vm.turn(|ctx| {
            web::call::<()>(
                ctx,
                "receiveMessage",
                (key, origin.as_str(), message.packet.decode(ctx)?),
            )
        })?;
        Ok(true)
    }
}
