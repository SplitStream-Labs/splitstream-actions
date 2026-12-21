# Clean fixtures

Every file in this directory looks suspicious to a naive grep but is safe.
`test/scanner-precision.test.ts` asserts the scanner reports **no** findings
here, so a rule change that starts flagging these lines fails CI.
