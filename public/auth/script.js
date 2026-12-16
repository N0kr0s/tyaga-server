const telegramButton = document.getElementById("telegramButton");
const twitchButton = document.getElementById("twitchButton");
const params = new URLSearchParams(window.location.search);
const hashParams = new URLSearchParams(
    window.location.hash.replace(/^#/, "")
);
const challenge = params.get("challenge") || hashParams.get("challenge");

telegramButton.addEventListener("click", () => {
    const telegramUrl = new URL("https://t.me/tyaga_game_bot/test");

    if (/^[0-9a-f]{64}$/i.test(challenge || "")) {
        telegramUrl.searchParams.set("startapp", challenge);
    }

    window.location.href = telegramUrl.toString();
});

twitchButton.addEventListener("click", () => {
    if (!/^[0-9a-f]{64}$/i.test(challenge || "")) {
        window.location.href = "/twitch/start";
        return;
    }

    const twitchUrl = new URL("/twitch/start", window.location.origin);
    twitchUrl.searchParams.set("challenge", challenge);
    window.location.href = twitchUrl.toString();
});
