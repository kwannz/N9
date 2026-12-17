// A cheap simulated person: asks a flash model on Berserk for the next human message in a room.
// Any failure falls back to the scripted line, so a lane never depends on this call succeeding.
import { GATEWAY_ACCOUNTS } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export const SIM_USER_MODEL = "deepseek-v4.1-flash";

const Completion = Schema.Struct({
  choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
});

export interface SimUserInput {
  readonly apiKey: Redacted.Redacted<string>;
  readonly persona: string;
  /** What the room said so far, oldest first, one line per message. */
  readonly transcript: ReadonlyArray<string>;
  /** What the message must achieve, such as naming a bot or asking for a word. */
  readonly goal: string;
  readonly fallback: string;
  /** Text the message must contain, such as an @mention; a reply without it is replaced. */
  readonly mustInclude?: ReadonlyArray<string>;
}

export const nextHumanMessage = Effect.fn("simUser.nextHumanMessage")(function* (
  input: SimUserInput,
) {
  const request = HttpClientRequest.post(
    `${GATEWAY_ACCOUNTS.berserk.origin}/v1/chat/completions`,
  ).pipe(
    HttpClientRequest.bearerToken(Redacted.value(input.apiKey)),
    HttpClientRequest.bodyJsonUnsafe({
      model: SIM_USER_MODEL,
      temperature: 0.7,
      max_tokens: 200,
      messages: [
        {
          role: "system",
          content: `You play a person in a group chat with coding bots. ${input.persona} Reply with only the next message you would send, one or two sentences, no quotes.`,
        },
        {
          role: "user",
          content: `Chat so far:\n${input.transcript.slice(-12).join("\n") || "(empty)"}\n\nYour next message must: ${input.goal}`,
        },
      ],
    }),
  );
  return yield* HttpClient.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Completion)),
    Effect.map((completion) => completion.choices[0]?.message.content.trim() ?? ""),
    Effect.timeout("30 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.map((text) =>
      text === "" || !(input.mustInclude ?? []).every((part) => text.includes(part))
        ? input.fallback
        : text,
    ),
    Effect.orElseSucceed(() => input.fallback),
  );
});
