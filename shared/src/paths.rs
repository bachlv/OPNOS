use std::fs;
use std::io::ErrorKind;

/// Use a previous default when present so upgrades keep their data or identity.
/// Let the caller report access errors instead of creating a new file elsewhere.
pub fn existing_or_default<'a>(legacy: &[&'a str], default: &'a str) -> &'a str {
    legacy
        .iter()
        .copied()
        .find(|path| !matches!(fs::symlink_metadata(path), Err(err) if err.kind() == ErrorKind::NotFound))
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_legacy_data_unless_no_previous_default_exists() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("legacy");
        let new = dir.path().join("opnos");
        let old = old.to_str().unwrap();
        let new = new.to_str().unwrap();

        assert_eq!(existing_or_default(&[old], new), new);
        fs::write(old, "existing data").unwrap();
        assert_eq!(existing_or_default(&[old], new), old);
        fs::write(new, "new data").unwrap();
        assert_eq!(existing_or_default(&[old], new), old);
    }
}
