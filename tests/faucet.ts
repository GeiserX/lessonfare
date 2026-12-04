import { setTimeout as sleep } from "node:timers/promises";

export async function fundTestWallet(address: string) {
  if (!/^ckt1[a-z0-9]{25,120}$/.test(address)) throw new Error("Testnet wallet address required");
  const endpoint = "https://faucet-api.nervos.org/claim_events";
  const deadline = Date.now() + 180_000;
  let claimId: string | undefined;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpoint + "/" + address, { signal: AbortSignal.timeout(8_000) });
      if (response.ok) {
        const payload = await response.json();
        const events = payload?.data ?? payload?.claimEvents?.data ?? [];
        const event = events.find((row: { id: string }) => !claimId || String(row.id) === claimId);
        const txHash = event?.attributes?.txHash;
        if (event?.attributes?.txStatus === "committed" && /^0x[a-f0-9]{64}$/.test(txHash)) return txHash as string;
        if (!event && !claimId) {
          const claim = await fetch(endpoint, {
            method: "POST",
            signal: AbortSignal.timeout(8_000),
            headers: { "Content-Type": "application/json", Origin: "https://faucet.nervos.org" },
            body: JSON.stringify({ claim_event: { address_hash: address, amount: "10000" } }),
          });
          if (claim.ok) {
            const result = await claim.json();
            const id = result?.data?.id ?? result?.claimEvent?.data?.id ?? result?.id;
            if (/^\d+$/.test(id)) claimId = String(id);
          }
        }
      }
    } catch (error) {
      console.warn("Retrying testnet faucet:", (error as Error).message);
    }
    await sleep(3_000);
  }
  throw new Error("Testnet faucet funding did not confirm");
}
