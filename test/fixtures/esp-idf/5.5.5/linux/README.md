# ESP-IDF 5.5.5 on Linux: not a capture

No Linux or macOS machine was available, so **nothing in this folder was produced
by EIM or run on Linux**.

`activate_idf_v5.5.5.sh` is `src-tauri/bash_scripts/activate_idf_template.sh` from
[espressif/idf-im-ui](https://github.com/espressif/idf-im-ui) at commit
`043ca81de5b723c4e1b95635929da912811e9586`, with its `{{placeholders}}` filled in by
hand. The file name, `~/.espressif/tools` location, venv path and `KEY:value` pairs
follow `get_version_paths`, `Settings::default`, `format_bash_env_pairs` and
`setup_environment_variables` in that repository. The tool versions are copied from
the Windows install and may differ on a real Linux one.

Replace it with a file from a real install when one is available, and move the
`[R]` markers in `src/adapters/espidf/env.ts` and `install.ts` when that happens.
