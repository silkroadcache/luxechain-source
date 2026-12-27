package app

import (
	sdkmath "cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"luxechain/config"
)

// Native LUXE ERC-20 balance watch.
//
// deposit() on the native ERC-20 hands LUXE straight back within the same transaction, and the
// guard refuses every Cosmos-side transfer to that address, so its balance should never grow.
// This watch is the backstop that shows the guard held: it records the balance when a block
// begins and, if the balance is higher when the block ends, emits a luxe_native_erc20_stranded
// event and logs an error so operators and monitoring see it. It doesn't halt the chain:
// stranded LUXE is lost to its sender but harms nobody else.
//
// The recorded balance lives in memory only. BeginBlocker always sets it before EndBlocker reads
// it, and every node computes it from the same state, so the result is deterministic.

// EventTypeNativeERC20Stranded is emitted when LUXE lands on the native ERC-20 address.
const EventTypeNativeERC20Stranded = "luxe_native_erc20_stranded"

func (app *LuxeApp) nativeERC20Balance(ctx sdk.Context) sdkmath.Int {
	return app.BankKeeper.GetBalance(ctx, sdk.AccAddress(nativeERC20Bytes), config.LuxeDenom).Amount
}

func (app *LuxeApp) recordNativeERC20Balance(ctx sdk.Context) {
	app.nativeERC20BalanceAtBegin = app.nativeERC20Balance(ctx)
}

func (app *LuxeApp) watchNativeERC20Balance(ctx sdk.Context) {
	before := app.nativeERC20BalanceAtBegin
	if before.IsNil() {
		before = sdkmath.ZeroInt()
	}
	after := app.nativeERC20Balance(ctx)
	if !after.GT(before) {
		return
	}
	added := after.Sub(before)
	ctx.EventManager().EmitEvent(sdk.NewEvent(EventTypeNativeERC20Stranded,
		sdk.NewAttribute("address", config.LuxeNativeERC20),
		sdk.NewAttribute("added", added.String()),
		sdk.NewAttribute("balance", after.String()),
	))
	ctx.Logger().Error("LUXE stranded on the native ERC-20 address", "added", added, "balance", after)
}
