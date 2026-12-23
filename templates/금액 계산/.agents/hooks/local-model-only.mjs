export default ({ event, provider }) =>
  event === 'beforeModel' && (provider === 'ollama' || provider === 'lmstudio')
