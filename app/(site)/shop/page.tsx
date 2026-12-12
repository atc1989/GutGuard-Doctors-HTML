import Shoplet from "@/components/Shoplet";
import { mayaBaseUrl } from "@/lib/maya";
import { isVaultEnabled } from "@/lib/maya-vault";

export const metadata = {
  title: "Shop",
  description: "Order Gutguard SynBIOTIC+ online.",
};

export default function ShopPage() {
  // Maya's public key is made for the browser: it can only turn a card into a one-time token.
  const publicKey = process.env.MAYA_PUBLIC_KEY?.trim();
  const vault = isVaultEnabled() && publicKey ? { publicKey, apiBase: mayaBaseUrl.replace(/\/+$/, "") } : null;
  return <Shoplet vault={vault} />;
}
