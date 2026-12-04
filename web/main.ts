import "./style.css";

const app = document.querySelector<HTMLElement>("#app")!;
const theme = document.querySelector<HTMLButtonElement>("#theme")!;

function setTheme(light: boolean) {
  document.documentElement.dataset.theme = light ? "light" : "dark";
  theme.setAttribute("aria-pressed", String(light));
  theme.textContent = light ? "Dark theme" : "Light theme";
}

setTheme(localStorage.getItem("lessonfare-theme") === "light");
theme.onclick = () => {
  const light = document.documentElement.dataset.theme !== "light";
  localStorage.setItem("lessonfare-theme", light ? "light" : "dark");
  setTheme(light);
};

function landing() {
  app.innerHTML = `
    <section class="hero">
      <div>
        <h1>Good lessons.<br><em>Pay by the minute.</em></h1>
        <p>Meet your tutor on video. Pay as you learn, and stop paying when the lesson pauses.</p>
        <div class="actions">
          <a class="button" href="/demo">Try a demo lesson</a>
          <a class="button secondary" href="/teach">I teach</a>
          <a class="button secondary" href="/join">I have a link</a>
        </div>
      </div>
      <aside class="meter-preview" aria-label="Example lesson meter">
        <p class="eyebrow"><span class="dot"></span> Example lesson</p>
        <strong>12:45</strong>
        <p>Time paid</p>
        <dl><div><dt>Rate</dt><dd>0.12 CKB/min</dd></div><div><dt>Paid</dt><dd>1.53 CKB</dd></div></dl>
      </aside>
    </section>
    <section class="how-it-works" aria-labelledby="how-title">
      <h2 id="how-title">How it works</h2>
      <ol>
        <li>Open your tutor’s link and join a video call.</li>
        <li>Pay your tutor over Fiber Network every 5 seconds while the lesson runs.</li>
        <li>End the lesson whenever you like. You’ll both get the same receipt.</li>
      </ol>
      <p>This preview uses test CKB.</p>
    </section>`;
}

function join() {
  app.innerHTML = `
    <section class="panel stack">
      <h1>Open a lesson link</h1>
      <form id="join-form" class="stack">
        <label for="link">Link from your tutor</label>
        <input id="link" type="url" name="link" required autocomplete="url" placeholder="https://lessonfare.geiser.cloud/t/…">
        <p id="link-help" role="status"></p>
        <button class="button">Open link</button>
      </form>
    </section>`;
  const form = document.querySelector<HTMLFormElement>("#join-form")!;
  form.onsubmit = event => {
    event.preventDefault();
    const link = new URL(String(new FormData(form).get("link")));
    if (link.origin === location.origin && /^\/t\/[a-z0-9-]+$/.test(link.pathname)) {
      location.assign(link.pathname);
    } else {
      document.querySelector("#link-help")!.textContent = "Enter the LessonFare link your tutor sent you.";
    }
  };
}

const path = location.pathname;
if (path === "/") landing();
else if (path === "/join") join();
else if (path === "/demo") void import("./product.ts").then(product => product.demo());
else if (path === "/teach") void import("./product.ts").then(product => product.teach());
else if (/^\/t\/[a-z0-9-]+$/.test(path)) void import("./product.ts").then(product => product.tutorCard(path.slice(3)));
else if (/^\/r\/[0-9a-f-]{36}$/.test(path)) void import("./product.ts").then(product => product.showReceipt(path.slice(3)));
else app.innerHTML = `<section class="panel stack"><h1>Lesson unavailable</h1><p>Check the link you received from your tutor.</p><a href="/join">Open a lesson link</a></section>`;
