# Calf milk (colostrum) notice — IDEA, not started

> Note only. Nothing built yet.

## Wat
Na 'n `calving` event: vir **5 dae vanaf kalfdatum** wys die melkoptekening-skerm by daardie koei 'n waarskuwing: "Melk moet na die kalfie gaan."

## Reëls
- Die waarskuwing is net 'n **aanduiding**. Dit dryf geen besluit nie.
- Die gebruiker kan altyd kies om die melk te gebruik (dag 4 gebeur gereeld).
- Twee keuses by die koei:
  1. **Na kalfie** — litres tel **nie** by die dag se melktotaal nie.
  2. **Gebruik die melk** — litres word **by die dag se totaal getel**, soos gewoonlik.
- Geen outomatiese uitsluiting nie. Die keuse is altyd die gebruiker s'n.

## Verslag
- Kalfie-melk gaan na dieselfde plek/verslag as onttrekking-weggooimelk (discarded-milk report, `discarded` records).
- Met 'n duidelike aanduiding/rede: "Na kalfie" (apart van "Onttrekking").

## Oop vrae (later besluit)
- Nuwe veld op `milk_records` (bv. `discard_reason = 'calf'`) of aparte vlag? Migrasie nodig.
- Dae-venster (5) vas of per plaas instelbaar?
- Sync/offline: nuwe veld deur write service, sync push en Dexie.
- i18n: en + af.
- Analytics: `wasted-milk` moet kalfie-melk apart kan wys.
