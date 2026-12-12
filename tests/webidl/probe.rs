mod cases;

fn main() -> domport_runtime::contract::PortResult<()> {
    macro_rules! exercise {
        ($($case:ident),*) => {$({
            cases::$case()?;
            println!("{} {}", std::env::consts::OS, stringify!($case));
        })*}
    }
    exercise!(
        bindings, events, mutations, streaming, scheduling, modules, workers, framework
    );
    Ok(())
}
