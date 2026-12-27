# Upgrading LuxeChain

Every node must switch to new software at the **same block height**, or the network splits.
LuxeChain does this the standard Cosmos way: governance approves an upgrade plan with a name
and a height; at that height every node stops; Cosmovisor swaps in the new binary and restarts.

## On each node: Cosmovisor

`deploy/public-node/setup.sh` sets it up automatically when `build/cosmovisor` exists
(`make cosmovisor`, pinned to v1.7.3). Layout under the node's home:

```
~/.luxechain/cosmovisor/
  genesis/bin/luxechaind          the binary the chain started with
  upgrades/<name>/bin/luxechaind  a new release, placed by the operator before the upgrade height
  current -> genesis or upgrades/<name>
```

The service (`deploy/luxechaind-cosmovisor.service`) never downloads binaries by itself
(`DAEMON_ALLOW_DOWNLOAD_BINARIES=false`): each operator installs the reviewed release, so a
compromised download link can't take over the network. It backs up `data/` before swapping
(`UNSAFE_SKIP_BACKUP=false`), so keep free disk about the size of `data/`.

Validators: use the same unit and layout, then
`DAEMON_NAME=luxechaind DAEMON_HOME=$HOME/.luxechain cosmovisor init $(which luxechaind)`.

## Making an upgrade

1. **Code.** In the new release, register a handler named after the upgrade, before the app
   loads its latest version (in `NewLuxeApp`):

   ```go
   app.UpgradeKeeper.SetUpgradeHandler("v2", func(ctx context.Context, plan upgradetypes.Plan, vm module.VersionMap) (module.VersionMap, error) {
       // state migrations for this release, if any
       return app.ModuleManager.RunMigrations(ctx, app.configurator, vm)
   })
   ```

   If the release adds or removes a module store, also set the store loader for that upgrade
   (`upgradetypes.UpgradeStoreLoader`). Keep the fixed-supply and native-ERC-20 checks passing:
   run the full test suite, the 4-validator testnet test and the invariant fuzz on the new binary.

2. **Release.** Tag it, publish the binary and its SHA-256, and give validators time to review.

3. **Install, before the height.** Each operator puts the new binary at
   `~/.luxechain/cosmovisor/upgrades/v2/bin/luxechaind` and checks `luxechaind version` and
   the SHA-256. Nothing changes until the height.

4. **Proposal.** Submit a software-upgrade proposal (`luxechaind tx upgrade software-upgrade v2
   --upgrade-height <H> ...`) with `<H>` far enough ahead for the voting period plus installs.
   Validators vote.

5. **At height H** every node stops with "UPGRADE "v2" NEEDED"; Cosmovisor backs up, switches
   `current` to `upgrades/v2`, and restarts. Watch `journalctl -u luxechaind` and the node
   watcher; blocks resume once validators with over 2/3 of the stake are on the new binary.

## Practise first

Run one throwaway upgrade on the public testnet early (a handler that does nothing), while
nothing is at stake. It checks the whole path: proposal, voting, every operator's Cosmovisor
layout, backups and restart.
