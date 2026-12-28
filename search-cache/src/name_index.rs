use crate::{FileNodes, NAME_POOL, SlabIndex};
use itertools::Itertools;
use search_cancel::CancellationToken;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Instant,
};
use thin_vec::ThinVec;
use tracing::info;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[repr(transparent)]
#[serde(transparent)]
pub struct SortedSlabIndices {
    indices: ThinVec<SlabIndex>,
}

impl SortedSlabIndices {
    pub fn new(index: SlabIndex) -> Self {
        Self {
            indices: ThinVec::from_iter([index]),
        }
    }

    pub fn len(&self) -> usize {
        self.indices.len()
    }

    pub fn is_empty(&self) -> bool {
        self.indices.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &SlabIndex> {
        self.indices.iter()
    }

    pub fn insert(&mut self, index: SlabIndex, slab: &FileNodes) {
        let Some(target_path) = slab.node_path(index) else {
            return;
        };
        if let Err(pos) = self.indices.binary_search_by(|existing| {
            slab.node_path(*existing)
                .expect("node in name index must resolve to a path")
                .cmp(&target_path)
        }) {
            self.indices.insert(pos, index);
        }
    }

    /// # Safety
    ///
    /// The index must be inserted with it's full path ordered.
    pub unsafe fn insert_ordered(&mut self, index: SlabIndex) {
        self.indices.push(index);
    }

    pub fn remove(&mut self, index: SlabIndex) -> bool {
        if let Some(pos) = self.indices.iter().position(|&existing| existing == index) {
            self.indices.remove(pos);
            true
        } else {
            false
        }
    }
}

#[derive(Clone, Default)]
pub struct NameIndex {
    map: BTreeMap<&'static str, SortedSlabIndices>,
    cjk_names: BTreeSet<&'static str>,
}

impl NameIndex {
    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn names_iter(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.map.keys().copied()
    }

    pub fn cjk_names_iter(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.cjk_names.iter().copied()
    }

    pub fn all_indices(&self, cancellation_token: CancellationToken) -> Option<Vec<SlabIndex>> {
        self.map
            .values()
            .flat_map(|indices| indices.iter().copied())
            .enumerate()
            .map(|(i, index)| {
                cancellation_token
                    .is_cancelled_sparse(i)
                    .map(|()| index)
                    .ok_or(())
            })
            .try_collect()
            .ok()
    }

    pub fn get(&self, name: &str) -> Option<&SortedSlabIndices> {
        self.map.get(name)
    }

    pub fn get_mut(&mut self, name: &str) -> Option<&mut SortedSlabIndices> {
        self.map.get_mut(name)
    }

    /// # Safety
    ///
    /// The index must be inserted with it's full path ordered.
    pub unsafe fn add_index_ordered(&mut self, name: &str, index: SlabIndex) {
        if let Some(existing) = self.map.get_mut(name) {
            unsafe {
                existing.insert_ordered(index);
            }
        } else {
            let interned = NAME_POOL.push(name);
            if crate::pinyin_match::has_cjk(interned) {
                self.cjk_names.insert(interned);
            }
            self.map.insert(interned, SortedSlabIndices::new(index));
        }
    }

    pub fn add_index(&mut self, name: &str, index: SlabIndex, slab: &FileNodes) {
        if let Some(existing) = self.map.get_mut(name) {
            existing.insert(index, slab);
        } else {
            let interned = NAME_POOL.push(name);
            if crate::pinyin_match::has_cjk(interned) {
                self.cjk_names.insert(interned);
            }
            self.map.insert(interned, SortedSlabIndices::new(index));
        }
    }

    pub fn remove_index(&mut self, name: &str, index: SlabIndex) -> bool {
        let Some(indices) = self.map.get_mut(name) else {
            return false;
        };
        let removed = indices.remove(index);
        if indices.is_empty() {
            self.map.remove(name);
            self.cjk_names.remove(name);
        }
        removed
    }

    pub fn remove(&mut self, name: &str) -> Option<SortedSlabIndices> {
        let removed = self.map.remove(name);
        if removed.is_some() {
            self.cjk_names.remove(name);
        }
        removed
    }

    pub(crate) fn as_persistent(&self) -> BTreeMap<Box<str>, SortedSlabIndices> {
        self.map
            .iter()
            .map(|(name, indices)| ((*name).to_string().into_boxed_str(), indices.clone()))
            .collect()
    }

    pub fn into_persistent(self) -> BTreeMap<Box<str>, SortedSlabIndices> {
        self.map
            .into_iter()
            .map(|(name, indices)| (name.to_string().into_boxed_str(), indices))
            .collect()
    }

    pub fn construct_name_pool(data: BTreeMap<Box<str>, SortedSlabIndices>) -> Self {
        let name_pool_time = Instant::now();
        let mut map = BTreeMap::new();
        let mut cjk_names = BTreeSet::new();
        for (name, indices) in data {
            let interned = NAME_POOL.push(&name);
            if crate::pinyin_match::has_cjk(interned) {
                cjk_names.insert(interned);
            }
            map.insert(interned, indices);
        }
        info!(
            "Name pool construction time: {:?}, count: {}",
            name_pool_time.elapsed(),
            NAME_POOL.len(),
        );
        Self { map, cjk_names }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cjk_names_iter_stays_in_sync_across_mutations() {
        let mut idx = NameIndex::default();
        let i1 = SlabIndex::new(1);
        let i2 = SlabIndex::new(2);
        let i3 = SlabIndex::new(3);
        let i4 = SlabIndex::new(4);

        unsafe {
            idx.add_index_ordered("readme.md", i1);
            idx.add_index_ordered("合同.pdf", i2);
            idx.add_index_ordered("合同.pdf", i3);
            idx.add_index_ordered("报告.docx", i4);
        }

        let cjk: Vec<&str> = idx.cjk_names_iter().collect();
        assert_eq!(cjk, vec!["合同.pdf", "报告.docx"]);

        // Removing one occurrence of a duplicate CJK name keeps it indexed.
        assert!(idx.remove_index("合同.pdf", i2));
        let cjk: Vec<&str> = idx.cjk_names_iter().collect();
        assert_eq!(cjk, vec!["合同.pdf", "报告.docx"]);

        // Removing the last occurrence drops it from cjk_names.
        assert!(idx.remove_index("合同.pdf", i3));
        let cjk: Vec<&str> = idx.cjk_names_iter().collect();
        assert_eq!(cjk, vec!["报告.docx"]);

        // Full remove drops it from cjk_names.
        assert!(idx.remove("报告.docx").is_some());
        assert!(idx.cjk_names_iter().next().is_none());

        // Round-trip through persistent storage rebuilds cjk_names.
        unsafe {
            idx.add_index_ordered("预算.xlsx", i2);
        }
        let rebuilt = NameIndex::construct_name_pool(idx.into_persistent());
        let cjk: Vec<&str> = rebuilt.cjk_names_iter().collect();
        assert_eq!(cjk, vec!["预算.xlsx"]);
    }
}
