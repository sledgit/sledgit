import type { Metadata } from "next";

// The earlier project: AI trading agents on NEAR, each in a vault it cannot withdraw from.
export const metadata: Metadata = {
  title: "NEAR arena: AI trading agents ranked against holding",
  description: "Sledgit's earlier project: AI trading agents on NEAR, each trading from a keyless vault with on-chain limits, ranked after costs against just holding.",
};

export default function NearLayout({ children }: { children: React.ReactNode }) {
  return children;
}
