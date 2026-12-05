# Changelog

## Unreleased

### Changed

- The copyright holder in LICENSE is now NorthStar Systems and Operations, LLC, which owns
  Keel from 2026-11-18.

### Fixed

- Vanta: a person's groups now export as group names, read from `/v1/groups`. Before,
  they exported as Vanta's internal group ids, so anyone picking a group in the
  importing tool saw a list of ids. An id with no matching group is dropped. When the
  groups list cannot be read, people export with no groups rather than with ids.

## 0.1.1

### Fixed

- Vanta: a risk with no likelihood or impact now exports them as null. Before, a null
  or blank score became 0 and the 1-5 clamp raised it to 1, so an unscored Vanta risk
  arrived as likelihood 1, impact 1: an assessment nobody made. Residual scores, blank
  strings and non-numeric values get the same treatment. The other adapters already
  exported an unscored risk as null, and the bundle's `BundleRisk` type allows it.

## 0.1.0

Not recorded here. This file starts at 0.1.1; the git history covers earlier changes.
