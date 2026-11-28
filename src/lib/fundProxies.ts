/**
 * Mutual funds only price once a day, after the close, and are not on the
 * live feed. Each of these index funds has an exchange-traded fund tracking
 * the same (or a near-identical) index, whose live move is used to estimate
 * the mutual fund's.
 */
const FUND_PROXIES: Record<string, string> = {
  // Vanguard
  VFIAX: "VOO",
  VFINX: "VOO",
  VTSAX: "VTI",
  VTSMX: "VTI",
  VIGAX: "VUG",
  VVIAX: "VTV",
  VHYAX: "VYM",
  VLCAX: "VV",
  VIMAX: "VO",
  VMGMX: "VOT",
  VMVAX: "VOE",
  VSMAX: "VB",
  VSGAX: "VBK",
  VSIAX: "VBR",
  VEXAX: "VXF",
  VTWAX: "VT",
  VTIAX: "VXUS",
  VGTSX: "VXUS",
  VTMGX: "VEA",
  VEMAX: "VWO",
  VBTLX: "BND",
  VBMFX: "BND",
  VTABX: "BNDX",
  VGSLX: "VNQ",
  VDADX: "VIG",
  VITAX: "VGT",
  // Actively managed, so the bond index fund is only a close match.
  VFICX: "VCIT",
  VFIDX: "VCIT",
  // Fidelity
  FXAIX: "VOO",
  FNILX: "VOO",
  FSKAX: "VTI",
  FZROX: "VTI",
  FTIHX: "VXUS",
  FZILX: "VXUS",
  FSPSX: "VEA",
  FPADX: "VWO",
  FSMDX: "VO",
  FSMAX: "VXF",
  FSSNX: "IWM",
  FSPGX: "VUG",
  FXNAX: "BND",
  // Schwab
  SWPPX: "VOO",
  SWTSX: "VTI",
  SWISX: "SCHF",
  SWAGX: "SCHZ",
};

/** The exchange-traded stand-in for a mutual fund, if one is known. */
export function proxyFor(ticker: string): string | null {
  return FUND_PROXIES[ticker.trim().toUpperCase()] ?? null;
}
