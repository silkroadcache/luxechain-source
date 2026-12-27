package app

import (
	"bytes"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	erc20types "github.com/cosmos/evm/x/erc20/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v11/modules/apps/transfer/types"

	errorsmod "cosmossdk.io/errors"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/bech32"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	govv1beta1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1beta1"

	"luxechain/config"
)

// Native LUXE ERC-20 guard.
//
// The native LUXE ERC-20 precompile lives at 0xEeee…EEeE (luxe1amhw…). No key controls that
// address, so LUXE sent there by a Cosmos-side transfer is stranded permanently. It can't simply
// go in BlockedAddresses: EVM value transfers check that list too, and the precompile's WETH-style
// deposit() receives LUXE by value transfer, so blocking it would break deposit() and the DeFi
// integrations that rely on it.
//
// Instead, this file refuses the address only on the Cosmos-side paths that move funds to a
// named recipient, and leaves EVM execution untouched:
//   - an ante check on Cosmos transactions (including messages nested in authz MsgExec and in
//     governance proposals, and legacy community-pool-spend proposal content), and
//   - the bank keeper handed to the IBC transfer module, which reports the address as blocked,
//     so an incoming ICS-20 transfer to it fails with an error acknowledgement and is refunded
//     on the sending chain.

var nativeERC20Bytes = common.HexToAddress(config.LuxeNativeERC20).Bytes()

// isNativeERC20Address reports whether addr, as 0x-hex or bech32 (any prefix), is the native
// LUXE ERC-20 address. Unparseable strings return false; their own message handlers reject them.
func isNativeERC20Address(addr string) bool {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return false
	}
	if common.IsHexAddress(addr) {
		return bytes.Equal(common.HexToAddress(addr).Bytes(), nativeERC20Bytes)
	}
	_, bz, err := bech32.DecodeAndConvert(addr)
	return err == nil && bytes.Equal(bz, nativeERC20Bytes)
}

// recipients returns the addresses a message sends funds to (or directs future funds to).
func recipients(msg sdk.Msg) []string {
	switch m := msg.(type) {
	case *banktypes.MsgSend:
		return []string{m.ToAddress}
	case *banktypes.MsgMultiSend:
		out := make([]string, 0, len(m.Outputs))
		for _, o := range m.Outputs {
			out = append(out, o.Address)
		}
		return out
	case *vestingtypes.MsgCreateVestingAccount:
		return []string{m.ToAddress}
	case *vestingtypes.MsgCreatePermanentLockedAccount:
		return []string{m.ToAddress}
	case *vestingtypes.MsgCreatePeriodicVestingAccount:
		return []string{m.ToAddress}
	case *distrtypes.MsgSetWithdrawAddress:
		return []string{m.WithdrawAddress}
	case *distrtypes.MsgCommunityPoolSpend:
		return []string{m.Recipient}
	case *erc20types.MsgConvertCoin:
		return []string{m.Receiver}
	case *erc20types.MsgConvertERC20:
		return []string{m.Receiver}
	case *govv1.MsgExecLegacyContent:
		if content, err := govv1.LegacyContentFromMessage(m); err == nil {
			return legacyContentRecipients(content)
		}
	case *govv1beta1.MsgSubmitProposal:
		return legacyContentRecipients(m.GetContent())
	}
	return nil
}

// legacyContentRecipients covers pre-v1 governance proposal content. LuxeChain's legacy router
// only accepts text proposals, so a community-pool spend can't run this way anyway; refusing it
// here as well means the guard doesn't depend on that router staying as it is.
func legacyContentRecipients(content govv1beta1.Content) []string {
	//lint:ignore SA1019 deliberate: legacy content must still be recognised so it can be refused
	if p, ok := content.(*distrtypes.CommunityPoolSpendProposal); ok {
		return []string{p.Recipient}
	}
	return nil
}

// checkNoNativeERC20Recipient rejects any message (or nested message) that would send funds to
// the native LUXE ERC-20 address.
func checkNoNativeERC20Recipient(msgs []sdk.Msg, depth int) error {
	return walkMsgs(msgs, depth, func(msg sdk.Msg) error {
		for _, r := range recipients(msg) {
			if isNativeERC20Address(r) {
				return errorsmod.Wrapf(sdkerrors.ErrUnauthorized,
					"%s is the native LUXE ERC-20 contract address and can't receive Cosmos transfers "+
						"(no key controls it, so the funds would be lost); use the ERC-20 transfer() instead", r)
			}
		}
		return nil
	})
}

// nativeERC20GuardedBank is the bank keeper given to the IBC transfer module only. It reports
// the native ERC-20 address as blocked, so ICS-20 refuses it as a receiver (error ack, refund).
type nativeERC20GuardedBank struct {
	ibctransfertypes.BankKeeper
}

func (b nativeERC20GuardedBank) BlockedAddr(addr sdk.AccAddress) bool {
	return bytes.Equal(addr, nativeERC20Bytes) || b.BankKeeper.BlockedAddr(addr)
}
