package app

import (
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	sdkmath "cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	govv1beta1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1beta1"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"

	"luxechain/config"
)

// The EVM module sets process-wide configuration once, so one app is shared by the tests in this
// package; each test works on a cached context that is thrown away.
var (
	sharedAppOnce sync.Once
	sharedLuxeApp *LuxeApp
)

func testApp(t *testing.T) (*LuxeApp, sdk.Context) {
	t.Helper()
	sharedAppOnce.Do(func() { sharedLuxeApp = Setup(t, "luxechain-test-1", config.EVMChainID) })
	ctx, _ := sharedLuxeApp.NewContext(false).CacheContext()
	return sharedLuxeApp, ctx
}

func sends(n int) []sdk.Msg {
	msgs := make([]sdk.Msg, n)
	for i := range msgs {
		msgs[i] = &banktypes.MsgSend{FromAddress: someoneBech32, ToAddress: someoneBech32, Amount: oneLuxe}
	}
	return msgs
}

func TestCheckTxSize(t *testing.T) {
	require.NoError(t, checkTxSize(sends(MaxMsgsPerTx)))
	err := checkTxSize(sends(MaxMsgsPerTx + 1))
	require.Error(t, err)
	require.Contains(t, err.Error(), "more than 32 messages")

	// Nested messages count: one MsgExec carrying 32 sends is 33 messages.
	grantee := sdk.MustAccAddressFromBech32(someoneBech32)
	exec := authz.NewMsgExec(grantee, sends(MaxMsgsPerTx))
	require.Error(t, checkTxSize([]sdk.Msg{&exec}))
	exec = authz.NewMsgExec(grantee, sends(MaxMsgsPerTx-1))
	require.NoError(t, checkTxSize([]sdk.Msg{&exec}))

	// The ante handler applies it before anything else.
	ante := NewLuxeAnteHandler(func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) { return ctx, nil })
	_, err = ante(sdk.Context{}, fakeTx{sends(MaxMsgsPerTx + 1)}, false)
	require.Error(t, err)
}

func TestCheckFixedSupplyParams(t *testing.T) {
	gov := authtypes.NewModuleAddress(govtypes.ModuleName).String()
	update := func(min, max string) *minttypes.MsgUpdateParams {
		p := minttypes.DefaultParams()
		p.MintDenom = config.LuxeDenom
		p.InflationMin = sdkmath.LegacyMustNewDecFromStr(min)
		p.InflationMax = sdkmath.LegacyMustNewDecFromStr(max)
		p.InflationRateChange = sdkmath.LegacyZeroDec()
		p.MaxSupply = MaxSupply
		return &minttypes.MsgUpdateParams{Authority: gov, Params: p}
	}
	withMax := func(max sdkmath.Int) *minttypes.MsgUpdateParams {
		m := update("0", "0")
		m.Params.MaxSupply = max
		return m
	}

	require.NoError(t, checkFixedSupplyParams([]sdk.Msg{update("0", "0")}, 0))
	require.NoError(t, checkFixedSupplyParams([]sdk.Msg{withMax(MaxSupply.QuoRaw(2))}, 0))
	for _, m := range []sdk.Msg{update("0", "0.02"), update("0.01", "0.01"), withMax(sdkmath.ZeroInt()), withMax(MaxSupply.AddRaw(1))} {
		err := checkFixedSupplyParams([]sdk.Msg{m}, 0)
		require.Error(t, err)
		require.Contains(t, err.Error(), "fixed supply")
	}

	// The usual route is a governance proposal; it is refused at submission.
	prop, err := govv1.NewMsgSubmitProposal([]sdk.Msg{update("0", "0.1")}, oneLuxe, someoneBech32, "", "t", "s", false)
	require.NoError(t, err)
	require.Error(t, checkFixedSupplyParams([]sdk.Msg{prop}, 0))
}

func TestSupplyCap(t *testing.T) {
	app, ctx := testApp(t)
	require.NoError(t, app.checkSupplyCap(ctx))

	// Bring supply to exactly the cap: still fine.
	supply := app.BankKeeper.GetSupply(ctx, config.LuxeDenom).Amount
	require.NoError(t, app.BankKeeper.MintCoins(ctx, minttypes.ModuleName,
		sdk.NewCoins(sdk.NewCoin(config.LuxeDenom, MaxSupply.Sub(supply)))))
	require.NoError(t, app.checkSupplyCap(ctx))

	// One aluxe more and the block fails, with an event saying why.
	require.NoError(t, app.BankKeeper.MintCoins(ctx, minttypes.ModuleName,
		sdk.NewCoins(sdk.NewCoin(config.LuxeDenom, sdkmath.OneInt()))))
	em := sdk.NewEventManager()
	err := app.checkSupplyCap(ctx.WithEventManager(em))
	require.Error(t, err)
	require.Contains(t, err.Error(), "exceeds the fixed cap")
	require.Len(t, em.Events(), 1)
	require.Equal(t, EventTypeSupplyCapExceeded, em.Events()[0].Type)

	// The real EndBlocker returns that error, which halts the chain.
	_, err = app.EndBlocker(ctx)
	require.Error(t, err)
}

func TestNativeERC20BalanceWatch(t *testing.T) {
	app, ctx := testApp(t)

	quiet := func() []sdk.Event {
		em := sdk.NewEventManager()
		app.watchNativeERC20Balance(ctx.WithEventManager(em))
		return em.Events()
	}

	app.recordNativeERC20Balance(ctx)
	require.Empty(t, quiet(), "nothing moved")

	// Bypass the ante guard (as a bug might) and put LUXE on the native address.
	coins := sdk.NewCoins(sdk.NewCoin(config.LuxeDenom, sdkmath.NewInt(7)))
	require.NoError(t, app.BankKeeper.MintCoins(ctx, minttypes.ModuleName, coins))
	require.NoError(t, app.BankKeeper.SendCoinsFromModuleToAccount(ctx, minttypes.ModuleName, sdk.AccAddress(nativeERC20Bytes), coins))

	events := quiet()
	require.Len(t, events, 1)
	require.Equal(t, EventTypeNativeERC20Stranded, events[0].Type)
	added, ok := events[0].GetAttribute("added")
	require.True(t, ok)
	require.Equal(t, "7", added.Value)

	// Next block starts from the new balance, so it is reported once, not every block.
	app.recordNativeERC20Balance(ctx)
	require.Empty(t, quiet())
}

// The legacy gov router accepts text proposals and refuses everything else, including a
// community-pool spend, at submission.
func TestLegacyGovRouterTextOnly(t *testing.T) {
	app, ctx := testApp(t)
	gov := authtypes.NewModuleAddress(govtypes.ModuleName).String()
	proposer := sdk.MustAccAddressFromBech32(someoneBech32)

	text, err := govv1.NewLegacyContent(govv1beta1.NewTextProposal("t", "d"), gov)
	require.NoError(t, err)
	_, err = app.GovKeeper.SubmitProposal(ctx, []sdk.Msg{text}, "", "t", "d", proposer, false)
	require.NoError(t, err)

	//lint:ignore SA1019 deliberate: legacy content must still be recognised so it can be refused
	spend, err := govv1.NewLegacyContent(&distrtypes.CommunityPoolSpendProposal{
		Title: "t", Description: "d", Recipient: someoneBech32, Amount: oneLuxe,
	}, gov)
	require.NoError(t, err)
	_, err = app.GovKeeper.SubmitProposal(ctx, []sdk.Msg{spend}, "", "t", "d", proposer, false)
	require.ErrorIs(t, err, govtypes.ErrNoProposalHandlerExists)
}
