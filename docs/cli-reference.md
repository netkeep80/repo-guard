# Команды RepoGuard

Этот файл является GENERATED Projection из текущего CLI inventory и project-owned presentation model.

### `build`

Без сетевых вызовов материализует только явно принадлежащие Projection файлы и области; Requirement relation сама по себе не даёт write authority.

```bash
repo-guard build --base <sha> --head <sha> --outputs outputs.json
```

### `check`

Локально проверяет exact `BASE/HEAD`, Requirements, Relations, Constraints и Projection freshness/ownership без записи. Авторитетный структурный переход выводится только из полных точных неизменяемых снимков: появление/исчезновение пути даёт add/delete, изменение объекта или mode в том же классе — modify, смена класса regular file/symlink/gitlink — type_change. Git/GitHub rename presentation, similarity и previous_filename не являются причинной authority; relocation представлен delete+add. `git.changed_resources` считает эти структурные deltas. `git.changed_lines` — optional need-driven observation с семантикой `git-numstat-v2`: LocalGit получает его только для активного Constraint через изолированный Myers `--numstat --no-renames`, с indent heuristic, без external diff/textconv, с versioned `.gitattributes` exact HEAD; binary `-/-` не создаёт numeric observation. Отсутствующее обязательное observation остаётся RED; GitHub additions/deletions/patch не принимаются как trusted metric. Сериализованные/provider-controlled данные не могут сами объявить `changed_lines`: data-only snapshot path без trusted acquisition capability оставляет активный `git.changed_lines` RED; LocalGit передаёт такую capability как исполняемую функцию, а не как поле JSON.

```bash
repo-guard check --base <40-char-sha> --head <40-char-sha>
```

### `review-content`

Read-only advisory отчёт по изменившимся путям точных BASE/HEAD: Markdown и JavaScript, вхождения, UTF-8 диапазоны, изменения, структурные повторы и остаток. Для JS явно укажите независимый --parser-root с закреплённым Acorn 8.19.0 (npm lock); без него JS остаётся UNKNOWN. Парсер из проверяемого репозитория не загружается. .js требует явного package.json type, .mjs — module, .cjs — commonjs по расширению независимо от package.json type. Отчёт не изменяет check, не доказывает необходимость и не разрешает удаление. Дополнительно сравнивает существующие типизированные основания BASE/HEAD по точным целям и ролям, включая неизменённые цели затронутых требований, потерю последнего заявленного основания и сохранённые альтернативы. J2, lifecycle и файловое основание не подтверждают авторское принятие или назначение отдельной функции; неполные данные — UNKNOWN. --format summary даёт краткий обзор уже вычисленных изменений Requirement, оснований, структурных сигналов и UNKNOWN; полные данные остаются в text/JSON. Сводка не оценивает эквивалентность нормативных формулировок.

```bash
repo-guard review-content --base <sha> --head <sha> --format json --parser-root <trusted-toolchain>
```

### `sync-skill`

Явная операция подключения/обновления проектного скила из выбранного checkout или установленного пакета. Работает в корне consumer; сравнивает байты прежней и новой поставок, отказывает при локальном конфликте до записи, сохраняет остальные навыки. Не меняет Git index, не создаёт commit, не обращается к сети. Инструкции для Action-only, отдельного checkout и пакета: [доставка скила](docs/skill-integration.md) (из docs — [инструкция](skill-integration.md)).

```bash
repo-guard --repo-root "$CONSUMER" sync-skill --previous-root "$OLD_REPO_GUARD"
```
