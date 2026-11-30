package detector

import (
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"

	"snap-vault/internal/api"
	"snap-vault/internal/scan"
)

// BranchType 同步分支类型
type BranchType string

const (
	BranchA BranchType = "BranchA_NoOp"       // 分支 A: 完全一致，秒级跳过
	BranchB BranchType = "BranchB_FastAppend" // 分支 B: 纯时间戳递增新增，跳过拉取清单直接快速追加
	BranchC BranchType = "BranchC_Reconcile"  // 分支 C: 降级全量比对，拉取清单并双向对齐
)

// Decision 探测决策结果
type Decision struct {
	Branch      BranchType
	Description string
	DeltaFiles  []scan.LocalFile // 分支 B 命中时的纯新增文件
}

// Evaluate 根据本地扫描结果与远程聚合状态机计算应执行的分支
func Evaluate(local *scan.ScanResult, remote *api.CheckResponse) Decision {
	if remote.RemoteTombstoneCount != nil && *remote.RemoteTombstoneCount == 0 && strings.HasPrefix(remote.SyncDigest, "v1:") {
		if local.Count == remote.RemoteCount && matchesDigest(local.Files, remote.SyncDigest) {
			return Decision{
				Branch:      BranchA,
				Description: "本地与服务端截图版本一致，无需拉取清单",
			}
		}
		if local.Count > remote.RemoteCount {
			var existing, delta []scan.LocalFile
			for _, f := range local.Files {
				if f.OrigMtime > remote.RemoteLatestMtime {
					delta = append(delta, f)
				} else {
					existing = append(existing, f)
				}
			}
			if len(delta) == local.Count-remote.RemoteCount && matchesDigest(existing, remote.SyncDigest) {
				return Decision{
					Branch:      BranchB,
					Description: "命中 Fast-Path 快速追加机制！已有截图版本一致，仅上传时间递增的新增截图",
					DeltaFiles:  delta,
				}
			}
		}
	}

	// 降级进入分支 C: 全量对齐
	return Decision{
		Branch:      BranchC,
		Description: "状态未命中快速路径，降级拉取服务端清单执行全量比对 (Full Reconcile)",
	}
}

func matchesDigest(files []scan.LocalFile, digest string) bool {
	sorted := slices.Clone(files)
	slices.SortFunc(sorted, func(a, b scan.LocalFile) int { return strings.Compare(a.Key, b.Key) })
	hash := sha256.New()
	for _, f := range sorted {
		if f.OrigSize <= 0 || f.OrigSize > 9007199254740991 ||
			f.OrigMtime < -8640000000000 || f.OrigMtime > 8640000000000 {
			return false
		}
		// 服务端以相同的 UTF-8 Key 字节顺序和长度前缀计算 v1 摘要。
		fmt.Fprintf(hash, "%d:%s:%d:%d\n", len(f.Key), f.Key, f.OrigMtime, f.OrigSize)
	}
	return fmt.Sprintf("v1:%x", hash.Sum(nil)) == digest
}
