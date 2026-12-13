//! A module identity is the request URL. Relative imports use the final
//! response URL. Cycles close through the visited set, and QuickJS links
//! and evaluates the registered graph exactly once per realm.
use super::*;
use crate::policy::{Reservation, Resource as Charge};

enum Stage {
    Loading(Ticket),
    Registered {
        dependencies: Vec<String>,
        _charge: Reservation,
    },
    Failed(Failure),
}
struct Record {
    attributes: Attributes,
    stage: Stage,
    delay_load: bool,
}
#[derive(Default)]
pub(super) struct Modules {
    records: BTreeMap<String, Record>,
    classics: HashMap<String, (String, Attributes)>,
    pub imports: BTreeMap<u64, String>,
    inline: u64,
}

pub(super) enum Initiator {
    Element { parser: bool },
    Import { delay_load: bool },
}

fn inherited(attrs: &Attributes) -> Attributes {
    attrs
        .iter()
        .filter(|(key, _)| matches!(key.as_str(), "crossorigin" | "referrerpolicy" | "nonce"))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

impl Modules {
    pub(super) fn abort_loading(&mut self) -> Vec<u64> {
        for record in self.records.values_mut() {
            if matches!(record.stage, Stage::Loading(_)) {
                record.stage = Stage::Failed(PortError::Stale.into());
            }
        }
        std::mem::take(&mut self.imports).into_keys().collect()
    }
    // QuickJS reports a referrer by filename even for a function invoked
    // after its script returned. Two classic scripts with the same URL can
    // have different fetch options. Never use a real module URL as a key.
    pub fn classic_referrer(&mut self, node: NodeId, url: String, attrs: &Attributes) -> String {
        let attrs = inherited(attrs);
        if attrs.is_empty() {
            return url;
        }
        let key = format!("domport-classic:{node}");
        self.classics.insert(key.clone(), (url, attrs));
        key
    }
    pub fn associate(&self, resources: &mut Resources, key: &str, node: NodeId) {
        if let Some(record) = self.records.get(key)
            && let Stage::Loading(ticket) = record.stage
        {
            resources.associate(ticket, node)
        }
    }
    pub fn request(
        &mut self,
        vm: &Vm<Document>,
        resources: &mut Resources,
        base: &Url,
        url: &str,
        mut attrs: Attributes,
        initiator: Initiator,
    ) -> Result<String, Failure> {
        let (parser, delay_load) = match initiator {
            Initiator::Element { parser } => (parser, true),
            Initiator::Import { delay_load } => (false, delay_load),
        };
        let key = base.join(url).map_err(|_| Failure::Decode)?.to_string();
        if !attrs.contains_key("integrity")
            && let Some(integrity) = vm.module_integrity(&key)
        {
            attrs.insert("integrity".into(), integrity);
        }
        if let Some(existing) = self.records.get(&key) {
            let integrity = attr(&attrs, "integrity");
            let credentials = |attrs: &Attributes| {
                attr(attrs, "crossorigin").eq_ignore_ascii_case("use-credentials")
            };
            if credentials(&existing.attributes) != credentials(&attrs)
                || (!integrity.is_empty() && integrity != attr(&existing.attributes, "integrity"))
            {
                return Err(PortError::Denied.into());
            }
            return Ok(key);
        }
        if self.records.len() >= 4096 {
            return Err(PortError::Quota.into());
        }
        let ticket = resources.module_dependency(base, &key, &attrs, delay_load, parser)?;
        self.records.insert(
            key.clone(),
            Record {
                attributes: attrs,
                stage: Stage::Loading(ticket),
                delay_load,
            },
        );
        Ok(key)
    }
    pub fn inline(
        &mut self,
        vm: &Vm<Document>,
        resources: &mut Resources,
        base: &Url,
        source: &str,
        attrs: Attributes,
    ) -> Result<String, Failure> {
        self.inline = self.inline.checked_add(1).ok_or(PortError::Quota)?;
        let mut key = base.clone();
        key.set_fragment(Some(&format!("domport-inline-{}", self.inline)));
        let key = key.to_string();
        if self.records.contains_key(&key) {
            return Err(PortError::Incompatible.into());
        }
        let record = Record {
            attributes: attrs,
            stage: Stage::Failed(Failure::Decode),
            delay_load: true,
        };
        self.records.insert(key.clone(), record);
        self.register(vm, resources, &key, base, source)?;
        Ok(key)
    }
    fn register(
        &mut self,
        vm: &Vm<Document>,
        resources: &mut Resources,
        key: &str,
        base: &Url,
        text: &str,
    ) -> Result<(), Failure> {
        let charge = resources
            .policy()
            .budget()
            .reserve(Charge::ResponseBytes, text.len() as u64)?;
        let record = self.records.get(key).ok_or(PortError::Stale)?;
        let attrs = inherited(&record.attributes);
        let delay_load = record.delay_load;
        let names = scan::dependencies(text)?.unwrap_or_default();
        let mut dependencies = vec![];
        for name in names {
            let target = vm.resolve_module(base.as_str(), &name)?;
            let child = self.request(
                vm,
                resources,
                base,
                &target,
                attrs.clone(),
                Initiator::Import { delay_load },
            )?;
            dependencies.push(child);
        }
        vm.register_script_module(key, base.as_str(), text)?;
        self.records.get_mut(key).ok_or(PortError::Stale)?.stage = Stage::Registered {
            dependencies,
            _charge: charge,
        };
        Ok(())
    }
    /// Advance network completions only. The caller releases all graph and
    /// document borrows before it starts evaluation or settles import().
    pub fn advance(&mut self, vm: &Vm<Document>, resources: &mut Resources) -> PortResult<()> {
        // Bound a turn even for a chain of preloaded responses.
        for _ in 0..32 {
            let ready: Vec<_> = self
                .records
                .iter()
                .filter_map(|(key, record)| {
                    if let Stage::Loading(ticket) = record.stage {
                        resources
                            .outcome(ticket)
                            .map(|result| (key.clone(), ticket, result))
                    } else {
                        None
                    }
                })
                .collect();
            if ready.is_empty() {
                break;
            }
            for (key, ticket, result) in ready {
                let result = result.and_then(|response| {
                    let text = policy::source(
                        resources.policy(),
                        &response,
                        &self.records[&key].attributes,
                        true,
                    )?;
                    let mut base = network_url(&response.url)?;
                    if base.fragment().is_none() {
                        base.set_fragment(network_url(&key)?.fragment());
                    }
                    self.register(vm, resources, &key, &base, &text)
                });
                if let Err(error) = &result {
                    self.records.get_mut(&key).ok_or(PortError::Stale)?.stage =
                        Stage::Failed(error.clone())
                }
                resources.complete(ticket, result);
            }
        }
        Ok(())
    }
    pub fn ready(&self, key: &str) -> Option<Result<(), Failure>> {
        let mut work = vec![key];
        let mut visited = HashSet::new();
        let mut loading = false;
        while let Some(name) = work.pop() {
            if !visited.insert(name) {
                continue;
            }
            match self.records.get(name).map(|r| &r.stage) {
                Some(Stage::Registered { dependencies, .. }) => {
                    work.extend(dependencies.iter().map(String::as_str))
                }
                Some(Stage::Failed(error)) => return Some(Err(error.clone())),
                Some(Stage::Loading(_)) => loading = true,
                None => return Some(Err(PortError::Stale.into())),
            }
        }
        (!loading).then_some(Ok(()))
    }
    pub fn dynamic(
        &mut self,
        vm: &Vm<Document>,
        resources: &mut Resources,
        base: &str,
        name: &str,
    ) -> Result<String, Failure> {
        let (base, attrs) = if let Some((url, attrs)) = self.classics.get(base) {
            (url.as_str(), attrs.clone())
        } else {
            (
                base,
                self.records
                    .get(base)
                    .map(|record| inherited(&record.attributes))
                    .unwrap_or_default(),
            )
        };
        let url = vm.resolve_module(base, name)?;
        let base = network_url(base).unwrap_or_else(|_| resources.base().clone());
        self.request(
            vm,
            resources,
            &base,
            &url,
            attrs,
            Initiator::Import { delay_load: false },
        )
    }
}
