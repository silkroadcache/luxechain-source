package app

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	protov2 "google.golang.org/protobuf/proto"

	erc20types "github.com/cosmos/evm/x/erc20/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v11/modules/apps/transfer/types"

	sdkmath "cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	govv1beta1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1beta1"

	"luxechain/config"
)

const (
	nativeBech32   = "luxe1amhwamhwamhwamhwamhwamhwamhwamhww0k6uk"
	nativeHexLower = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
)

// someoneBech32 is an ordinary account (bytes 0x01…14), encoded properly so it parses.
var someoneBech32 = func() string {
	bz := make([]byte, 20)
	for i := range bz {
		bz[i] = byte(i + 1)
	}
	s, err := sdk.Bech32ifyAddressBytes("luxe", bz)
	if err != nil {
		panic(err)
	}
	return s
}()

var oneLuxe = sdk.NewCoins(sdk.NewCoin(config.LuxeDenom, sdkmath.NewIntWithDecimal(1, 18)))

func TestIsNativeERC20Address(t *testing.T) {
	for _, a := range []string{nativeBech32, nativeHexLower, config.LuxeNativeERC20, strings.ToUpper(nativeHexLower[2:]), " " + nativeBech32 + " "} {
		if strings.HasPrefix(a, "EEEE") {
			a = "0x" + a // upper-case hex body
		}
		require.True(t, isNativeERC20Address(a), a)
	}
	valoper, err := sdk.Bech32ifyAddressBytes("luxevaloper", nativeERC20Bytes)
	require.NoError(t, err)
	require.True(t, isNativeERC20Address(valoper), "any bech32 prefix with the same bytes")

	for _, a := range []string{"", someoneBech32, "0x0000000000000000000000000000000000000800", "not-an-address", "0xEeee"} {
		require.False(t, isNativeERC20Address(a), a)
	}
}

func TestCheckNoNativeERC20Recipient(t *testing.T) {
	sender := someoneBech32
	refused := map[string]sdk.Msg{
		"bank send (bech32)": &banktypes.MsgSend{FromAddress: sender, ToAddress: nativeBech32, Amount: oneLuxe},
		"bank send (hex)":    &banktypes.MsgSend{FromAddress: sender, ToAddress: config.LuxeNativeERC20, Amount: oneLuxe},
		"multi-send, second output": &banktypes.MsgMultiSend{
			Inputs:  []banktypes.Input{{Address: sender, Coins: oneLuxe.Add(oneLuxe...)}},
			Outputs: []banktypes.Output{{Address: sender, Coins: oneLuxe}, {Address: nativeBech32, Coins: oneLuxe}},
		},
		"vesting account":          &vestingtypes.MsgCreateVestingAccount{FromAddress: sender, ToAddress: nativeBech32, Amount: oneLuxe},
		"permanent locked account": &vestingtypes.MsgCreatePermanentLockedAccount{FromAddress: sender, ToAddress: nativeBech32, Amount: oneLuxe},
		"periodic vesting account": &vestingtypes.MsgCreatePeriodicVestingAccount{FromAddress: sender, ToAddress: nativeBech32},
		"reward withdraw address":  &distrtypes.MsgSetWithdrawAddress{DelegatorAddress: sender, WithdrawAddress: nativeBech32},
		"community pool spend":     &distrtypes.MsgCommunityPoolSpend{Authority: sender, Recipient: nativeBech32, Amount: oneLuxe},
		"ERC-20 convert coin":      &erc20types.MsgConvertCoin{Sender: sender, Receiver: config.LuxeNativeERC20},
		"ERC-20 convert to coin":   &erc20types.MsgConvertERC20{Sender: config.LuxeNativeERC20, Receiver: nativeBech32},
	}
	for name, msg := range refused {
		err := checkNoNativeERC20Recipient([]sdk.Msg{msg}, 0)
		require.Error(t, err, name)
		require.Contains(t, err.Error(), "native LUXE ERC-20", name)
	}

	allowed := []sdk.Msg{
		&banktypes.MsgSend{FromAddress: sender, ToAddress: someoneBech32, Amount: oneLuxe},
		&distrtypes.MsgSetWithdrawAddress{DelegatorAddress: sender, WithdrawAddress: someoneBech32},
		&erc20types.MsgConvertCoin{Sender: sender, Receiver: "0x0000000000000000000000000000000000000001"},
	}
	require.NoError(t, checkNoNativeERC20Recipient(allowed, 0))
}

func TestCheckNoNativeERC20RecipientNested(t *testing.T) {
	grantee := sdk.MustAccAddressFromBech32(someoneBech32)
	bad := &banktypes.MsgSend{FromAddress: someoneBech32, ToAddress: nativeBech32, Amount: oneLuxe}
	good := &banktypes.MsgSend{FromAddress: someoneBech32, ToAddress: someoneBech32, Amount: oneLuxe}

	exec := authz.NewMsgExec(grantee, []sdk.Msg{good, bad})
	require.Error(t, checkNoNativeERC20Recipient([]sdk.Msg{&exec}, 0), "inside authz MsgExec")

	okExec := authz.NewMsgExec(grantee, []sdk.Msg{good})
	require.NoError(t, checkNoNativeERC20Recipient([]sdk.Msg{&okExec}, 0))

	prop, err := govv1.NewMsgSubmitProposal([]sdk.Msg{&exec}, oneLuxe, someoneBech32, "", "t", "s", false)
	require.NoError(t, err)
	require.Error(t, checkNoNativeERC20Recipient([]sdk.Msg{prop}, 0), "inside a governance proposal")

	// Deep nesting is refused rather than walked without bound.
	var msg sdk.Msg = good
	for i := 0; i <= maxNestedMsgDepth+1; i++ {
		e := authz.NewMsgExec(grantee, []sdk.Msg{msg})
		msg = &e
	}
	err = checkNoNativeERC20Recipient([]sdk.Msg{msg}, 0)
	require.Error(t, err)
	require.Contains(t, err.Error(), "nested deeper")
}

// Legacy (pre-v1) proposal content: a community-pool spend to the native address is refused,
// whether submitted through gov v1 (MsgExecLegacyContent) or gov v1beta1.
func TestCheckNoNativeERC20RecipientLegacyContent(t *testing.T) {
	govAddr := someoneBech32
	//lint:ignore SA1019 deliberate: legacy content must still be recognised so it can be refused
	spend := func(to string) *distrtypes.CommunityPoolSpendProposal {
		//lint:ignore SA1019 deliberate: legacy content must still be recognised so it can be refused
		return &distrtypes.CommunityPoolSpendProposal{Title: "t", Description: "d", Recipient: to, Amount: oneLuxe}
	}

	bad, err := govv1.NewLegacyContent(spend(nativeBech32), govAddr)
	require.NoError(t, err)
	err = checkNoNativeERC20Recipient([]sdk.Msg{bad}, 0)
	require.Error(t, err)
	require.Contains(t, err.Error(), "native LUXE ERC-20")

	// ...also when it is one of a v1 proposal's messages.
	prop, err := govv1.NewMsgSubmitProposal([]sdk.Msg{bad}, oneLuxe, someoneBech32, "", "t", "s", false)
	require.NoError(t, err)
	require.Error(t, checkNoNativeERC20Recipient([]sdk.Msg{prop}, 0))

	legacy, err := govv1beta1.NewMsgSubmitProposal(spend(config.LuxeNativeERC20), oneLuxe, sdk.MustAccAddressFromBech32(someoneBech32))
	require.NoError(t, err)
	require.Error(t, checkNoNativeERC20Recipient([]sdk.Msg{legacy}, 0), "gov v1beta1")

	good, err := govv1.NewLegacyContent(spend(someoneBech32), govAddr)
	require.NoError(t, err)
	text, err := govv1.NewLegacyContent(govv1beta1.NewTextProposal("t", "d"), govAddr)
	require.NoError(t, err)
	require.NoError(t, checkNoNativeERC20Recipient([]sdk.Msg{good, text}, 0))
}

// Mixed nesting: a bad send inside a proposal inside authz inside authz is still found.
func TestCheckNoNativeERC20RecipientMixedNesting(t *testing.T) {
	grantee := sdk.MustAccAddressFromBech32(someoneBech32)
	bad := &banktypes.MsgSend{FromAddress: someoneBech32, ToAddress: config.LuxeNativeERC20, Amount: oneLuxe}
	prop, err := govv1.NewMsgSubmitProposal([]sdk.Msg{bad}, oneLuxe, someoneBech32, "", "t", "s", false)
	require.NoError(t, err)
	inner := authz.NewMsgExec(grantee, []sdk.Msg{prop})
	outer := authz.NewMsgExec(grantee, []sdk.Msg{&inner})
	err = checkNoNativeERC20Recipient([]sdk.Msg{&outer}, 0)
	require.Error(t, err)
	require.Contains(t, err.Error(), "native LUXE ERC-20")
}

type fakeTx struct{ msgs []sdk.Msg }

func (t fakeTx) GetMsgs() []sdk.Msg                    { return t.msgs }
func (t fakeTx) GetMsgsV2() ([]protov2.Message, error) { return nil, nil }

func TestLuxeAnteHandler(t *testing.T) {
	called := 0
	next := func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) { called++; return ctx, nil }
	ante := NewLuxeAnteHandler(next)

	_, err := ante(sdk.Context{}, fakeTx{[]sdk.Msg{&banktypes.MsgSend{FromAddress: someoneBech32, ToAddress: nativeBech32, Amount: oneLuxe}}}, false)
	require.Error(t, err)
	require.Equal(t, 0, called, "refused txs never reach the inner ante handler")

	_, err = ante(sdk.Context{}, fakeTx{[]sdk.Msg{&banktypes.MsgSend{FromAddress: someoneBech32, ToAddress: someoneBech32, Amount: oneLuxe}}}, false)
	require.NoError(t, err)
	require.Equal(t, 1, called)
}

type fakeBank struct {
	ibctransfertypes.BankKeeper
	blocked map[string]bool
}

func (b fakeBank) BlockedAddr(addr sdk.AccAddress) bool { return b.blocked[addr.String()] }

func TestNativeERC20GuardedBank(t *testing.T) {
	moduleAddr := sdk.MustAccAddressFromBech32(someoneBech32)
	g := nativeERC20GuardedBank{fakeBank{blocked: map[string]bool{moduleAddr.String(): true}}}
	require.True(t, g.BlockedAddr(sdk.AccAddress(nativeERC20Bytes)), "native ERC-20 address refused for IBC")
	require.True(t, g.BlockedAddr(moduleAddr), "addresses blocked by bank stay blocked")
	require.False(t, g.BlockedAddr(sdk.AccAddress(make([]byte, 20))), "others are untouched")
}
