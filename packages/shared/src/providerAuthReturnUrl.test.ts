import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["n9code"])("returns to %s Welcome and the selected settings instance", (scheme) => {
    expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
      `${scheme}://app/welcome#agents:machine-id`,
    );
    expect(
      providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
    ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
  });
  it("returns to the hosted web app, keeping the instance and stripping the code", () => {
    expect(
      providerAuthReturnUrl("https://n9.berserkapi.com/welcome?code=secret#agents:machine-id"),
    ).toBe("https://n9.berserkapi.com/welcome#agents:machine-id");
    expect(
      providerAuthReturnUrl(
        "https://n9.berserkapi.com/settings/providers?instanceId=work&code=secret",
      ),
    ).toBe("https://n9.berserkapi.com/settings/providers?instanceId=work");
    // A look-alike origin is not the hosted app.
    expect(providerAuthReturnUrl("https://n9.berserkapi.com.example/welcome")).toBeUndefined();
  });
  it.each([
    "n9code://attacker/welcome",
    "n9code://app/welcome/../evil",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
