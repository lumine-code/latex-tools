# latex-tools

Compile LaTeX documents with latexmk and view PDFs.

Includes SyncTeX support and LaTeX document discovery. The Tasks package runs compilation jobs, manages compile-on-save, collects output and publishes diagnostics.

## Features

- **Compilation**: build documents using `latexmk` with configurable engines.
- **Compile-on-save**: automatically recompile when the observed TeX source is saved.
- **Equation previews**: display the current equation in Hover or Documentation View with local MathJax.
- **PDF viewing**: open PDFs internally via [pdf-view](https://github.com/lumine-code/pdf-view) or in an external viewer.
- **SyncTeX**: forward and backward search between source and PDF.
- **Linter integration**: error and warning reporting through the shared Tasks service with clickable references to source locations.
- **Multiple builds**: compile multiple files simultaneously with independent build states.
- **Magic comments**: per-file engine and root selection with `% !TEX program` and `% !TEX root`.

![Compile a LaTeX document and inspect the generated PDF beside its source.](.github/demo.png)

## Installation

To install `latex-tools` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/latex-tools`.

## Usage

With [language-latex](https://github.com/lumine-code/language-latex) and [documentation-view](https://github.com/lumine-code/documentation-view) active, open Documentation View on an equation or point at it with [hover](https://github.com/lumine-code/hover). Inline and display formulas and math environments render locally, including in unsaved documents. No compiler runs for a preview. Turn off **Preview Equations** to disable this feature.

Previews use the current equation in isolation. Full builds can resolve document macros and additional packages. Incomplete equations and expressions over 4,096 UTF-16 units are skipped, as are previews whose SVG exceeds 512 Ki UTF-16 units.

Document compilation requires `latexmk` and a LaTeX distribution installed on your system.

- **Windows**: [MiKTeX](https://miktex.org/download) (includes `latexmk`) or [TeX Live](https://www.tug.org/texlive/)
- **macOS**: [MacTeX](https://www.tug.org/mactex/) or `brew install --cask mactex`
- **Linux**: e.g. `sudo apt install texlive-full latexmk`

Install and enable [tasks](https://github.com/lumine-code/tasks) for compilation jobs and file observation. LaTeX Tools registers its document provider through the shared Tasks service.

If `latexmk` is not in your PATH, set the full path in the package settings under **Path to latexmk**. The `latex-tools:global-rc` command opens your global `latexmkrc` file to customize `latexmk` behavior (e.g. glossaries support).

With **Clean auxiliary files after build** enabled, compilation runs normally, diagnostics are collected, and configured auxiliary files for the compiled document are removed only after success. The source, PDF and SyncTeX map are retained, and recorder dependencies remain available for diagnostic validity checks.

The shared Tasks status-bar control shows active jobs, retained logs and observed documents for every provider. Use **Packages > LaTeX Tools** for LaTeX commands and **Observed Files** for the roots that Tasks watches. Opening a PDF during a build waits for completion before showing the updated file.

For multi-file projects, use `% !TEX root` in the header to choose the main document explicitly. Otherwise, a source with its own `.synctex.gz` file is treated as the root. If neither applies, LaTeX Tools checks recorder files and direct or nested includes up to the project boundary. It prefers candidates with a SyncTeX map, followed by those with a matching `.fls` record or PDF, then documents with a root marker. If no candidate matches, it uses the source itself. Starting another document command in the same window cancels a pending search.

Successful executions offer **Open PDF** in their Tasks notification and detail toolbar when the declared PDF output is available, including up-to-date builds that reuse an existing PDF. The action opens that execution's output path and checks the file again before opening it; failed or cancelled executions do not offer it.

PDF View uses LaTeX Tools' PDF build provider to resolve the source and rebuild it with F12 through Tasks without opening its panel, including existing PDFs with no build history.

The Tasks service owns file observation and automatic compilation. Automatic compilation pauses while an open source document uses the None grammar. Selecting None cancels its queued automatic build and interrupts its running build; choosing a grammar lets later file changes compile again. The file remains on the observed-files list, and explicit build and file operations remain available.

Automatic LaTeX compilation follows saves of the observed root `.tex` file, including saves that write the same text. A generator can update figures and then save the root to request a build; `latexmk` decides what needs rebuilding. Changes to included chapters, PDFs, images, bibliography and style files, or generated auxiliary files alone do not trigger it. The compiler's complete input list remains available for diagnostic validity checks.

Tasks serializes LaTeX builds and cleanup in each working directory, including different root documents that can write the same auxiliary files. Direct `latexmk` commands in project task definitions use the same reservations while LaTeX Tools is active. When a latexmk configuration or command options can redirect output, Tasks serializes LaTeX work across the profile and PDF View pauses automatic refresh during the build. LaTeX Tools uses the directory report and TeX recorder from that invocation to verify the generated PDF and auxiliary paths. Preview, SyncTeX and cleanup use those verified paths. The job log records the trigger, compiler PID, root source and working directory. **Debug Mode** also sends these details to the developer console.

## Breadcrumb controls

For saved `.tex` files, the right side of the path offers **Compile**, **Stop Compilation**, **Compile on Save**, **Open PDF**, **Open PDF Beside Source** and **SyncTeX**. The last button jumps to the PDF position for the current source line. The controls follow the source in their own pane. Once a chapter's root is known, the build and compile-on-save indicators follow that root.

## Commands

Commands available in `lumine-workspace`:

- `latex-tools:global-rc`: open the global `latexmkrc` configuration file (creates it if missing),
- `latex-tools:observed-files`: list files observed for compile-on-save,
- `latex-tools:clear-all-observed-files`: stop observing all compile-on-save files,
- `latex-tools:compile`: compile the current LaTeX document using `latexmk`,
- `latex-tools:toggle-compile-on-save`: toggle automatic compilation when the active file is saved,
- `latex-tools:interrupt`: stop the current build process for the active file,
- `latex-tools:interrupt-all`: stop all running build processes,
- `latex-tools:clean`: remove auxiliary files generated during compilation,
- `latex-tools:clean-linter`: clear all linter messages,
- `latex-tools:kill-and-clean`: interrupt the build and clean auxiliary files,
- `latex-tools:open-pdf`: open the generated PDF in Lumine,
- `latex-tools:split-pdf-source`: open the PDF or its source in an adjacent pane,
- `latex-tools:synctex`: jump from source to corresponding PDF location (forward SyncTeX),
- `latex-tools:open-pdf-external`: open the generated PDF in an external viewer.

Commands resolve the active saved LaTeX file when dispatched from the menu or command palette.

Actions shown for `.latex-tools-observed-files-list`:

- `latex-tools:open-selected-file`: open the selected observed file,
- `latex-tools:open`: choose how and where to open the selected observed file,
- `latex-tools:open-external`: open the observed file in the configured external application,
- `latex-tools:show-in-folder`: reveal the observed file in the system file manager,
- `latex-tools:unobserve-selected-file`: stop observing the selected file,
- `latex-tools:clear-all-observed-files`: stop observing all compile-on-save files.

## Services

- [`breadcrumbs.controls`](https://github.com/lumine-code/breadcrumbs/blob/master/docs/breadcrumbs.controls.md) provides the LaTeX source actions on the path row.
- [`context-help.provider`](https://github.com/lumine-code/documentation-view/blob/master/docs/context-help.provider.md): provides previews of the equation under the pointer or cursor.
- `tree-view.sorting`: consumed to order observed source files by project.
- [`latex.synctex`](docs/latex.synctex.md): provides forward and backward synchronization between LaTeX source and PDF.
- [`pdf-view.build-provider`](https://github.com/lumine-code/pdf-view/blob/master/docs/pdf-view.build-provider.md): resolves PDF ownership, validates restored source hints against the root PDF path, and routes PDF View builds through LaTeX Tools.
- [`tasks`](https://github.com/lumine-code/tasks/blob/master/docs/tasks.md): consumed to register the `latex-tools` provider and share compilation jobs, output, diagnostics, PDF artifacts and file observation.
- `launcher`: consumed to choose how and where to open an observed source file.
- `open-external`: consumed to open generated PDFs and observed source files externally, or reveal observed files in the system file manager.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
