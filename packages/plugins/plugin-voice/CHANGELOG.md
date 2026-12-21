# Voice changelog

## 0.5.7

- A person with no saved call mode gets the live call whenever live calls are on, on Gemini or Grok. Before, live on Grok (the PAR-21283 setting) quietly sent them to Direct, where each turn waited for the agent run and only "One moment" played (PAR-21697).
- Direct: the "One moment" filler waits for speech-to-text text, so a not-heard turn never gets it, and it never plays twice without a reply or line after it.
- Direct: an empty transcript for real speech (1 s+, peak 0.15+) is tried once more; a second empty one is said aloud ("Sorry, I didn't catch that"). Turn rows record `sttRetried` and xAI's heard seconds (`sttAudioS`).
- Direct: when no engine will voice a reply, the call says so aloud with the browser voice: "Voice budget reached, I'll answer in the chat." for a cap or daily limit, else a plain can't-read line. Caps unchanged.
- A saved Direct Gemini choice whose key was removed stays Direct, on Grok.

## 0.5.6

- Gemini TTS gets a spend cap: USD 1 a UTC month and USD 0.10 a UTC day (plugin state `tts-spend`, kit counter). Each Gemini speak reserves `characters x 20` micro-USD before the call and settles the same figure. Over a cap there is no Gemini request and the panel falls to xAI TTS, as it does on any Gemini error. A call Google did not bill (401/403, 429) gives its reservation back. No UI change (PAR-17829 T3, PAR-21286).

## 0.5.5

- Gemini Live caps go down: USD 25 to USD 10 a month, USD 5 to USD 2 a day. Calls over a cap still fall back to Grok (PAR-17829 T1, PAR-21284).
