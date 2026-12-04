import { openWallet } from "../../web/fiber.ts";

const proxy = new URLSearchParams(location.search).get("hub") ?? undefined;
document.querySelector("button")!.onclick = () => {
  Object.assign(window, {
    wallet: openWallet("lessonfare-outage", proxy).then(async wallet => {
      await wallet.connect();
      return wallet;
    }),
  });
};
