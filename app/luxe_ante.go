package app

import (
	errorsmod "cosmossdk.io/errors"

	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	"github.com/cosmos/cosmos-sdk/x/authz"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
)

// LuxeChain's own transaction checks, run before the standard Cosmos EVM ante chain:
//   - size limits: a transaction may carry at most MaxMsgsPerTx messages in total, counting
//     messages nested in authz MsgExec and governance proposals, nested at most
//     maxNestedMsgDepth levels deep. Without this one Cosmos transaction could carry an
//     unbounded list that every node must decode, check and (for proposals) store.
//   - the native LUXE ERC-20 recipient guard (native_erc20_guard.go).
//   - the fixed-supply rule (fixed_supply.go).
//
// EVM transactions carry a single MsgEthereumTx and pass all three unchanged.

const (
	// MaxMsgsPerTx caps the messages in one transaction, nested messages included.
	MaxMsgsPerTx = 32
	// maxNestedMsgDepth bounds recursion into authz MsgExec / governance proposals.
	maxNestedMsgDepth = 5
)

// nestedMsgs returns the messages carried inside msg, if it is a wrapper.
func nestedMsgs(msg sdk.Msg) ([]sdk.Msg, error) {
	switch m := msg.(type) {
	case *authz.MsgExec:
		return m.GetMessages()
	case *govv1.MsgSubmitProposal:
		return m.GetMsgs()
	}
	return nil, nil
}

// walkMsgs calls visit on every message and every nested message, depth first. It fails if
// messages are nested deeper than maxNestedMsgDepth or a wrapper can't be decoded.
func walkMsgs(msgs []sdk.Msg, depth int, visit func(sdk.Msg) error) error {
	if depth > maxNestedMsgDepth {
		return errorsmod.Wrapf(sdkerrors.ErrInvalidRequest, "messages nested deeper than %d levels", maxNestedMsgDepth)
	}
	for _, msg := range msgs {
		if err := visit(msg); err != nil {
			return err
		}
		nested, err := nestedMsgs(msg)
		if err != nil {
			return err
		}
		if len(nested) > 0 {
			if err := walkMsgs(nested, depth+1, visit); err != nil {
				return err
			}
		}
	}
	return nil
}

// checkTxSize enforces MaxMsgsPerTx over all messages, nested ones included. It stops counting
// as soon as the limit is passed, so an oversized transaction costs little to reject.
func checkTxSize(msgs []sdk.Msg) error {
	count := 0
	errTooMany := errorsmod.Wrapf(sdkerrors.ErrInvalidRequest,
		"transaction carries more than %d messages (nested messages count too)", MaxMsgsPerTx)
	err := walkMsgs(msgs, 0, func(sdk.Msg) error {
		count++
		if count > MaxMsgsPerTx {
			return errTooMany
		}
		return nil
	})
	return err
}

// NewLuxeAnteHandler wraps the standard ante handler with LuxeChain's own checks.
func NewLuxeAnteHandler(next sdk.AnteHandler) sdk.AnteHandler {
	return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		msgs := tx.GetMsgs()
		if err := checkTxSize(msgs); err != nil {
			return ctx, err
		}
		if err := checkNoNativeERC20Recipient(msgs, 0); err != nil {
			return ctx, err
		}
		if err := checkFixedSupplyParams(msgs, 0); err != nil {
			return ctx, err
		}
		return next(ctx, tx, simulate)
	}
}
