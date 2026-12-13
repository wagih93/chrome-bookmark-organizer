# Manual smoke test checklist (Release 1.8)

1. Load unpacked extension in `chrome://extensions` and open popup.
2. In **Local LLM settings**, test a localhost endpoint and save settings.
3. In **Scope and protected folders**:
   - Select a non-default scope mode (for example selected folders or added-since).
   - Mark at least one folder as protected.
   - Save settings and reopen popup; confirm selections persist.
4. In **Rules, taxonomy, and output preferences**:
   - Add a domain rule and confirm it appears in the list.
   - Export rules JSON, then import it back.
   - Set taxonomy lines, output language, max depth, and folder naming style.
5. Run **Analyze bookmarks**.
   - Confirm progress/log updates continue if popup is closed/reopened.
   - Confirm completed job shows plan results.
6. In plan review:
   - Move confidence slider and verify low-confidence items can be deselected by threshold.
   - Edit title/folder for one card and save; source should become user edit.
   - Use bulk move and bulk keep on filtered items.
   - Switch to **Folders** view and rename a grouped target folder.
7. Verify protected-folder bookmarks are kept with protected reason and are not applied.
8. In **Safety nets**, download JSON and HTML backups.
9. Apply selected changes:
   - With deletion disabled, ensure delete actions are not applied.
   - With deletion enabled + consent, apply and verify status/log summary.
10. Use **Undo last changes** and verify bookmarks return.
11. Reopen popup and confirm undo history entries are listed.
12. If empty folders exist under `AI Organized`, use cleanup button (with deletion gate/consent) and verify undo can restore.
