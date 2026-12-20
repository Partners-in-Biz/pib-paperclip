# Voice changelog

## 0.5.6

- Gemini TTS gets a spend cap: USD 1 a UTC month and USD 0.10 a UTC day (plugin state `tts-spend`, kit counter). Each Gemini speak reserves `characters x 20` micro-USD before the call and settles the same figure. Over a cap there is no Gemini request and the panel falls to xAI TTS, as it does on any Gemini error. A call Google did not bill (401/403, 429) gives its reservation back. No UI change (PAR-17829 T3, PAR-21286).

## 0.5.5

- Gemini Live caps go down: USD 25 to USD 10 a month, USD 5 to USD 2 a day. Calls over a cap still fall back to Grok (PAR-17829 T1, PAR-21284).
