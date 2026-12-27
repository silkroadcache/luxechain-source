// Compiles tests/evm/contracts/*.sol with solc-js (no native toolchain needed).
"use strict";
const fs = require("fs");
const path = require("path");
const solc = require("solc");

function compile(file) {
  const src = fs.readFileSync(path.join(__dirname, "contracts", file), "utf8");
  const input = {
    language: "Solidity",
    sources: { [file]: { content: src } },
    settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const contracts = out.contracts[file];
  const result = {};
  for (const [name, c] of Object.entries(contracts)) result[name] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object };
  return result;
}

module.exports = { compile };
if (require.main === module) {
  const r = compile(process.argv[2] || "PrecompileProbe.sol");
  for (const [n, c] of Object.entries(r)) console.log(n, (c.bytecode.length - 2) / 2, "bytes,", c.abi.length, "ABI entries");
}
