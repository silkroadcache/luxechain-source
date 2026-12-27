package config

import "testing"

func TestExpectedEVMChainID(t *testing.T) {
	for id, want := range map[string]uint64{
		"luxechain-1":         LuxeEVMChainID,
		"luxechain-local-1":   LuxeEVMChainID,
		"luxechain-testnet-1": LuxeTestnetEVMChainID,
		"luxechain-testnet-2": LuxeTestnetEVMChainID,
	} {
		if got := ExpectedEVMChainID(id); got != want {
			t.Errorf("%s: got %d, want %d", id, got, want)
		}
	}
	if LuxeEVMChainID == LuxeTestnetEVMChainID {
		t.Fatal("testnet and mainnet must not share an EVM chain ID")
	}
}
