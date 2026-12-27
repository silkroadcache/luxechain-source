package app

import (
	"fmt"

	errorsmod "cosmossdk.io/errors"
	sdkmath "cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"

	"luxechain/config"
)

// Fixed supply.
//
// LuxeChain launches 1,000,000,000 LUXE with 0% inflation, and nothing in the app mints LUXE
// after genesis. Two pieces of code make that a rule the chain enforces rather than a setting:
//   - checkFixedSupplyParams refuses any mint-parameter update (normally a governance
//     proposal) that would allow inflation, so the promise can't be voted away by accident.
//   - checkSupplyCap runs at the end of every block. If total LUXE ever exceeds the cap, a bug
//     or exploit minted it; the block fails and the chain halts on every validator at the same
//     height, before the new coins can be moved, so the cause can be fixed by an upgrade.
//
// Supply can still go down (slashing and burnt governance deposits), which is allowed.

// MaxSupply is 1,000,000,000 LUXE in aluxe (18 decimals).
var MaxSupply = sdkmath.NewIntWithDecimal(1, 27)

// EventTypeSupplyCapExceeded is emitted (and logged) just before the chain halts.
const EventTypeSupplyCapExceeded = "luxe_supply_cap_exceeded"

func checkFixedSupplyParams(msgs []sdk.Msg, depth int) error {
	return walkMsgs(msgs, depth, func(msg sdk.Msg) error {
		m, ok := msg.(*minttypes.MsgUpdateParams)
		if !ok {
			return nil
		}
		p := m.Params
		if !p.InflationMax.IsNil() && p.InflationMax.IsPositive() ||
			!p.InflationMin.IsNil() && p.InflationMin.IsPositive() {
			return errorsmod.Wrap(sdkerrors.ErrUnauthorized,
				"LuxeChain has a fixed supply of 1,000,000,000 LUXE: mint parameters can't enable inflation "+
					"(inflation_min and inflation_max must stay 0)")
		}
		// max_supply = 0 means "unlimited" to the mint module, so 0 or anything above 1B is refused.
		if p.MaxSupply.IsNil() || !p.MaxSupply.IsPositive() || p.MaxSupply.GT(MaxSupply) {
			return errorsmod.Wrap(sdkerrors.ErrUnauthorized,
				"LuxeChain has a fixed supply of 1,000,000,000 LUXE: mint max_supply must stay at most "+
					"1,000,000,000 LUXE (0 would mean unlimited)")
		}
		return nil
	})
}

// checkSupplyCap returns an error, after emitting an event, if total LUXE exceeds MaxSupply.
func (app *LuxeApp) checkSupplyCap(ctx sdk.Context) error {
	supply := app.BankKeeper.GetSupply(ctx, config.LuxeDenom).Amount
	if supply.LTE(MaxSupply) {
		return nil
	}
	ctx.EventManager().EmitEvent(sdk.NewEvent(EventTypeSupplyCapExceeded,
		sdk.NewAttribute("supply", supply.String()),
		sdk.NewAttribute("cap", MaxSupply.String()),
	))
	err := fmt.Errorf("total supply %s%s exceeds the fixed cap of %s%s: halting so the excess can't move",
		supply, config.LuxeDenom, MaxSupply, config.LuxeDenom)
	ctx.Logger().Error("SUPPLY CAP EXCEEDED", "err", err)
	return err
}
