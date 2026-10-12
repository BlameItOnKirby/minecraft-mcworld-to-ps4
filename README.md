# Minecraft `.mcworld` → PS4 Save Converter

Convert Minecraft Bedrock worlds (`.mcworld`, from PC or mobile) into **decrypted PS4 save folders** — ready to re-encrypt and load on a stock PlayStation. No jailbreak required.

This was built by reverse-engineering the decrypted PS4 save format and verified end-to-end with a real converted world.

## The format

A decrypted PS4 Minecraft save (CUSA00744) is just a standard Bedrock world folder with Sony's `sce_sys/` alongside it:

```
BedrockWorldXXXXXXXXXX@P1/
├── level.dat               # world metadata (little-endian NBT)
├── level.dat_old
├── levelname.txt
├── world_behavior_packs.json
├── world_resource_packs.json
├── db/                     # Mojang's LevelDB fork (chunks, entities, players)
│   ├── 000001.ldb
│   ├── ...
│   └── MANIFEST-000001
└── sce_sys/
    ├── param.sfo           # SUBTITLE = menu name, SAVEDATA_DIRECTORY = folder name
    ├── keystone
    └── icon0.png
```

**The LevelDB fork matters.** Mojang's fork differs from stock LevelDB:

| Detail | Stock LevelDB | Mojang fork |
|--------|---------------|-------------|
| SStable magic | `57fb808852dbfdfb` | `57fb808b247547db` |
| Compression type 4 | — | raw DEFLATE |
| Block CRCs | stock | non-stock |

Stock LevelDB tools (plyvel, etc.) **must never open these databases** — they perform recovery on open and corrupt them. This script never opens the database; it only checks the 8-byte trailer magic and copies the files.

**`param.sfo` patching.** The converter reuses `sce_sys/` (keystone + icons) from your template save and patches two fields: `SUBTITLE` (the name shown in the PS4 menu — set to the world name) and `SAVEDATA_DIRECTORY` (must exactly match the new save folder name, e.g. `BedrockWorldXXXXXXXXXX@P1`).

## Requirements

- Python 3.8+
- No dependencies — standard library only

## Usage

```bash
# Basic: .mcworld + a decrypted PS4 save as template -> output directory
python3 mcworld_to_ps4.py myworld.mcworld my_decrypted_ps4_save/ out/

# Override the name shown in the PS4 menu
python3 mcworld_to_ps4.py myworld.mcworld my_decrypted_ps4_save/ out/ --save-name "My World"

# Different profile suffix (default P1)
python3 mcworld_to_ps4.py myworld.mcworld my_decrypted_ps4_save/ out/ --profile P2
```

The template can be **any** decrypted PS4 Minecraft save — only its `sce_sys/` is used. The script prints the world's name, game version, seed, and game mode, warns if the world references behavior/resource packs, then writes:

- `out/BedrockWorldXXXXXXXXXX@P1/` — the decrypted PS4 save folder
- `out/BedrockWorldXXXXXXXXXX@P1.txt` — conversion info
- `out/Minecraft_CUSA00744_BedrockWorldXXXXXXXXXX_P1.zip` — the save folder's contents at zip root (`ZIP_STORED`), ready for save-encryption tools

## Full workflow

This tool produces the *decrypted* PS4 save — the layer your save tools work with. To get it onto a console:

1. Convert: `python3 mcworld_to_ps4.py myworld.mcworld my_decrypted_save/ out/`
2. Decrypt one of your own PS4 Minecraft saves to use as the template (any world works).
3. Re-encrypt and re-sign the converted save with your usual process (garlicsaves, Apollo Save Tool, etc.).
4. Copy it back to the console via USB.

The world must come from a Bedrock version your PS4 build can open — the console migrates older worlds on first load. Worlds that reference behavior/resource packs will warn: install those packs on the PS4 separately (or bundle them into the world folder before converting).

## Verification

- SStable trailer magic verified as Mojang fork on a real decrypted PS4 save (CUSA00744, 12 tables).
- `level.dat` parsed (little-endian NBT): world name, seed, game mode, version.
- Converted output's `db/` re-read with a pure-Python fork reader: all keys/chunks intact.
- End-to-end test: PC `.mcworld` → converted → re-encrypted → loaded on a stock PlayStation.

## Disclaimer

Not affiliated with Mojang, Microsoft, or Sony. For interoperability and personal backup use. Back up your saves before converting — use at your own risk.
