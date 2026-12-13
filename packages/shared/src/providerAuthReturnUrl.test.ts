import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["t4code"])("returns to %s Welcome and the selected settings instance", (scheme) => {
    expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
      `${scheme}://app/welcome#agents:machine-id`,
    );
    expect(
      providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
    ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
  });
  it("returns to the hosted web app, keeping the instance and stripping the code", () => {
    expect(
      providerAuthReturnUrl("https://app.t4.codes/welcome?code=secret#agents:machine-id"),
    ).toBe("https://app.t4.codes/welcome#agents:machine-id");
    expect(
      providerAuthReturnUrl("https://app.t4.codes/settings/providers?instanceId=work&code=secret"),
    ).toBe("https://app.t4.codes/settings/providers?instanceId=work");
    // A look-alike origin is not the hosted app.
    expect(providerAuthReturnUrl("https://app.t4.codes.example/welcome")).toBeUndefined();
  });
  it.each([
    "t4code://attacker/welcome",
    "t4code://app/welcome/../evil",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
