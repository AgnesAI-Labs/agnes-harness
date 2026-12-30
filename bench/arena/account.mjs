// Prints the `config.save` request that registers the run's model, from the environment. It goes to
// `agh api config.save --params -` through a pipe and never to a file: it holds the key.
//
// No thinking field is sent with a request, so the provider's own default depth applies. The reasoning a
// reply came with still goes back with the next request: AGH does that for the models it knows, and for
// any other name when the account declares its thinking levels (THINKING_LEVELS), which by itself sends
// nothing either.
const { env } = process
const model = env.MODEL
const levels = (env.THINKING_LEVELS ?? '').split(',').filter(Boolean)
const images = env.IMAGE_INPUT !== '0'
process.stdout.write(
  JSON.stringify({
    providerId: 'openai-compatible',
    accountId: 'bench',
    label: 'bench',
    baseUrl: env.OPENAI_BASE_URL,
    apiKey: env.AGH_BENCH_API_KEY,
    model,
    modelSelection: [model],
    makeDefault: true,
    models: [
      {
        id: model,
        name: model,
        limitsUserOverride: true,
        contextWindow: Number(env.CONTEXT_WINDOW ?? 1048576),
        maxTokens: Number(env.MAX_OUTPUT_TOKENS ?? 131072),
        // A declared model takes text only unless its account says otherwise.
        input: images ? ['text', 'image'] : ['text'],
        inputUserOverride: true,
        // No price: with one, the credit limit of the preset could end a long attempt.
        ...(levels.length ? { thinkingEfforts: Object.fromEntries(levels.map((one) => [one, one])) } : {}),
      },
    ],
  }),
)
