package app

// RegisterUpgradeHandlers registers handlers for on-chain software upgrades.
//
// LuxeChain has had no upgrades yet. To add one: pick a name (e.g. "v2"), register a
// handler here with app.UpgradeKeeper.SetUpgradeHandler that calls
// app.ModuleManager.RunMigrations, add any new stores via an UpgradeStoreLoader, and pass
// a governance software-upgrade proposal with the same name. The template's example
// handler ("v0.5.0-to-v0.6.0") was removed because it doesn't apply to this chain.
func (app LuxeApp) RegisterUpgradeHandlers() {}
