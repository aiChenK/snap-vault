package syncer

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"snap-vault/internal/api"
	"snap-vault/internal/config"
	"snap-vault/internal/detector"
	"snap-vault/internal/imageproc"
	"snap-vault/internal/scan"
)

var (
	ErrCircuitBreakerTriggered = errors.New("触发删除安全熔断门槛：待删除比例超 20% 且数量 > 30 张，已安全终止")
)

// LocalTrashDirName 本地回退回收站目录名 (系统回收站不可用时使用；位于截图目录下，扫描器自动忽略隐藏目录)
const LocalTrashDirName = ".snapvault-trash"

// Syncer 同步调度与执行器
type Syncer struct {
	cfg       *config.Config
	apiClient *api.Client
}

// NewSyncer 创建同步调度器
func NewSyncer(cfg *config.Config) *Syncer {
	return &Syncer{
		cfg:       cfg,
		apiClient: api.NewClient(cfg.Server, cfg.Key),
	}
}

// Run 执行完整的同步生命周期
func (s *Syncer) Run() error {
	startTime := time.Now()
	fmt.Printf("[SnapVault] 正在扫描本地目录: %s ...\n", s.cfg.Dir)

	// 1. 本地扫描
	localScan, err := scan.ScanDirectory(s.cfg.Dir)
	if err != nil {
		return fmt.Errorf("本地目录扫描失败: %w", err)
	}
	fmt.Printf("[SnapVault] 本地发现 %d 张截图 (最新修改时间: %s)\n",
		localScan.Count, formatTimestamp(localScan.LatestMtime))

	// 2. 轻量聚合状态探测
	fmt.Printf("[SnapVault] 正在探测服务端状态 (机器名: %s) ...\n", s.cfg.Machine)
	checkResp, err := s.apiClient.Check(s.cfg.Machine)
	if err != nil {
		return fmt.Errorf("服务端探测请求失败: %w", err)
	}
	fmt.Printf("[SnapVault] 服务端状态: 已存 %d 张截图 (最新修改时间: %s)\n",
		checkResp.RemoteCount, formatTimestamp(checkResp.RemoteLatestMtime))

	// 3. 决策状态机判定
	decision := detector.Evaluate(localScan, checkResp)
	fmt.Printf("[决策状态机] %s\n", decision.Description)

	switch decision.Branch {
	case detector.BranchA:
		fmt.Printf("✓ 全部截图已为最新状态，无需传输 (耗时: %v)\n", time.Since(startTime))
		return nil

	case detector.BranchB:
		fmt.Printf("⚡ 启动 Fast-Path 快速追加！待上传增量截图: %d 张\n", len(decision.DeltaFiles))
		if s.cfg.DryRun {
			fmt.Println("[DryRun] 演练模式：跳过实际上传")
			return nil
		}
		if err := s.uploadFilesConcurrently(decision.DeltaFiles); err != nil {
			return err
		}
		fmt.Printf("🎉 快速追加完成！耗时: %v\n", time.Since(startTime))
		return nil

	case detector.BranchC:
		return s.executeReconcile(localScan, checkResp, startTime)

	default:
		return fmt.Errorf("未知决策分支: %s", decision.Branch)
	}
}

// executeReconcile 执行分支 C: 全量拉取清单对齐与熔断保护
func (s *Syncer) executeReconcile(localScan *scan.ScanResult, checkResp *api.CheckResponse, startTime time.Time) error {
	fmt.Println("[降级全量对齐] 正在从服务端下载完整清单 (GET /api/manifest)...")
	manifest, err := s.apiClient.GetManifest(s.cfg.Machine)
	if err != nil {
		return fmt.Errorf("拉取清单失败: %w", err)
	}

	// 构建远端有效集合与软删除墓碑集合
	remoteValidMap := make(map[string]api.ManifestItem)
	tombstoneMap := make(map[string]api.ManifestItem)
	for key, item := range manifest.Items {
		if item.DeletedAt == nil {
			remoteValidMap[key] = item
		} else {
			tombstoneMap[key] = item
		}
	}

	// 构建本地集合
	localMap := make(map[string]scan.LocalFile)
	for _, f := range localScan.Files {
		localMap[f.Key] = f
	}

	var failures []error
	var toUpload []scan.LocalFile
	var toLocalTrash []scan.LocalFile
	replacements := make(map[string]scan.LocalFile)
	versionedAck := checkResp.RemoteTombstoneCount != nil
	for _, f := range localScan.Files {
		if tombstone, exists := tombstoneMap[f.Key]; exists {
			switch {
			case !tombstone.HasOriginalVersion():
				failures = append(failures, fmt.Errorf("%s 的旧墓碑缺少版本信息，已保留本地文件", f.Key))
			case sameVersion(f, tombstone):
				toLocalTrash = append(toLocalTrash, f)
			case versionedAck:
				replacements[f.Key] = f
			default:
				failures = append(failures, fmt.Errorf("%s 已换成新版本，请先升级服务端以确认旧墓碑", f.Key))
			}
			continue
		}
		current, exists := remoteValidMap[f.Key]
		if current.DeleteStartedAt != nil {
			failures = append(failures, fmt.Errorf("%s 在服务端有待重试的删除", f.Key))
			continue
		}
		if !exists || !sameVersion(f, current) {
			toUpload = append(toUpload, f)
		}
	}

	// 计算待从服务端删除集合
	var toDelete []string
	for rKey := range remoteValidMap {
		if _, exists := localMap[rKey]; !exists {
			toDelete = append(toDelete, rKey)
		}
	}

	fmt.Printf("[比对结果] 待上传: %d 张，待从服务端删除: %d 张，服务端已删除待本地清理: %d 张\n",
		len(toUpload)+len(replacements), len(toDelete), len(toLocalTrash))

	// 安全熔断检查 1 (Deletion Circuit Breaker - 服务端方向)
	// 当待删除比例超过 20% 且数量大于 30 张时，必须显式携带 -force-delete
	if len(toDelete) > 30 && float64(len(toDelete))/float64(len(remoteValidMap)) > 0.20 {
		if !s.cfg.ForceDelete {
			fmt.Println("----------------------------------------------------------------------")
			fmt.Printf("⚠️  [安全熔断警告] 待删除数量 (%d 张) 超过服务端总数的 20%% 且大于 30 张！\n", len(toDelete))
			fmt.Println("这通常发生于：")
			fmt.Println("  1. 本地截图目录配置有误或移动了路径；")
			fmt.Println("  2. 用户无意间清空或更换了本地游戏截图文件夹。")
			fmt.Println("为防止误删云端备份，同步已自动熔断中止。")
			fmt.Println("如您确实在本地主动删除了这些截图，请加上 -force-delete 参数重新运行。")
			fmt.Println("----------------------------------------------------------------------")
			return ErrCircuitBreakerTriggered
		}
		fmt.Println("⚠️  已携带 -force-delete 参数，绕过熔断门槛继续执行同步删除。")
	}

	// 安全熔断检查 2 (Deletion Circuit Breaker - 本地方向)
	// 服务端删除传播到本地时同样受保护，防止服务端清单异常导致误清空本地目录
	if len(toLocalTrash) > 30 && float64(len(toLocalTrash))/float64(localScan.Count) > 0.20 {
		if !s.cfg.ForceDelete {
			fmt.Println("----------------------------------------------------------------------")
			fmt.Printf("⚠️  [安全熔断警告] 服务端已删除待本地清理数量 (%d 张) 超过本地总数的 20%% 且大于 30 张！\n", len(toLocalTrash))
			fmt.Println("这通常发生于：")
			fmt.Println("  1. 服务端清单被误操作或他人大量删除；")
			fmt.Println("  2. 本地目录与该机器名的服务端数据不匹配 (例如更换了机器名)。")
			fmt.Println("为防止误清空本地截图，同步已自动熔断中止。")
			fmt.Println("如您确实希望将这些本地文件移入回收站，请加上 -force-delete 参数重新运行。")
			fmt.Println("----------------------------------------------------------------------")
			return ErrCircuitBreakerTriggered
		}
		fmt.Println("⚠️  已携带 -force-delete 参数，绕过本地清理熔断门槛继续执行。")
	}

	if s.cfg.DryRun {
		fmt.Println("[DryRun] 演练模式：跳过实际删除与上传")
		return errors.Join(failures...)
	}

	// 执行服务端删除同步
	if len(toDelete) > 0 {
		fmt.Printf("[同步删除] 正在将 %d 个文件从服务端软删除至回收站...\n", len(toDelete))
		for i, delKey := range toDelete {
			if err := s.apiClient.Delete(s.cfg.Machine, delKey); err != nil {
				failures = append(failures, fmt.Errorf("远端删除 %s: %w", delKey, err))
			} else {
				fmt.Printf("  [%d/%d] 已从远端同步移除: %s\n", i+1, len(toDelete), delKey)
			}
		}
	}

	// 执行服务端删除的本地传播: 优先移入系统回收站 (macOS 废纸篓 / Windows 回收站 / gio trash)，
	// 系统回收站不可用时回退至截图目录下的 .snapvault-trash 文件夹
	trashed := make(map[string]bool)
	if len(toLocalTrash) > 0 {
		fmt.Printf("[本地清理] 正在将 %d 个服务端已删除的文件移入回收站 (优先系统回收站)...\n", len(toLocalTrash))
		for i, f := range toLocalTrash {
			result, err := s.trashLocalVersion(f)
			if err != nil {
				failures = append(failures, fmt.Errorf("本地回收 %s: %w", f.OrigName, err))
			} else {
				trashed[f.Key] = true
				fmt.Printf("  [%d/%d] %s\n", i+1, len(toLocalTrash), result)
			}
		}
	}

	// 墓碑确认上报 (Tombstone GC): 本地已确认删除的墓碑通知服务端永久清除清单条目与回收站文件
	// 注: 本次同步新建的服务端墓碑 (上方 toDelete 产生) 不在 tombstoneMap 中，
	//     自然保留一个同步周期的服务端回收站恢复窗口，待下次同步确认
	var ackKeys []string
	var refs []api.TombstoneRef
	for key, tombstone := range tombstoneMap {
		_, replacing := replacements[key]
		if _, exists := localMap[key]; exists && !trashed[key] && !replacing {
			continue
		}
		ackKeys = append(ackKeys, key)
		if versionedAck {
			ref := api.TombstoneRef{Key: key, DeletedAt: *tombstone.DeletedAt, DeletionID: tombstone.DeletionID}
			if tombstone.HasOriginalVersion() {
				ref.OrigMtime, ref.OrigSize = tombstone.OrigMtime, tombstone.OrigSize
			}
			refs = append(refs, ref)
		}
	}
	if len(ackKeys) > 0 {
		ackResp, err := s.apiClient.AckTombstones(s.cfg.Machine, ackKeys, refs)
		if err != nil {
			failures = append(failures, err)
		}
		if ackResp != nil {
			fmt.Printf("[墓碑确认] 已确认 %d 个墓碑同步完成，服务端永久清除条目并清理回收站文件 %d 个\n",
				ackResp.Purged, ackResp.TrashCleaned)
			for _, key := range ackResp.PurgedKeys {
				if f, exists := replacements[key]; exists {
					toUpload = append(toUpload, f)
					delete(replacements, key)
				}
			}
		}
	}
	for key := range replacements {
		failures = append(failures, fmt.Errorf("%s 的旧墓碑尚未确认，新版本待上传", key))
	}

	// 执行增量上传
	if len(toUpload) > 0 {
		fmt.Printf("[增量上传] 正在上传 %d 张新增截图...\n", len(toUpload))
		if err := s.uploadFilesConcurrently(toUpload); err != nil {
			failures = append(failures, err)
		}
	}

	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	fmt.Printf("🎉 全量对齐完成！耗时: %v\n", time.Since(startTime))
	return nil
}

func sameVersion(file scan.LocalFile, item api.ManifestItem) bool {
	return item.HasOriginalVersion() && file.OrigMtime == *item.OrigMtime && file.OrigSize == item.OrigSize
}

func (s *Syncer) trashLocalVersion(file scan.LocalFile) (string, error) {
	info, err := os.Stat(file.OrigPath)
	if errors.Is(err, os.ErrNotExist) {
		return "文件已不存在: " + file.OrigName, nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.ModTime().Unix() != file.OrigMtime || info.Size() != file.OrigSize {
		return "", errors.New("扫描后文件版本已变化")
	}
	if err := trashToSystem(file.OrigPath); err != nil {
		dst, fallbackErr := s.moveToLocalTrash(file)
		if fallbackErr != nil {
			return "", fmt.Errorf("系统回收站: %v，本地回收站: %w", err, fallbackErr)
		}
		return "已移入本地回收站: " + dst, nil
	}
	return "已移入系统回收站: " + file.OrigName, nil
}

// moveToLocalTrash 将服务端已删除的本地文件移入截图目录下的回收站 (按日期分组，重名自动追加序号)
func (s *Syncer) moveToLocalTrash(f scan.LocalFile) (string, error) {
	trashDir := filepath.Join(s.cfg.Dir, LocalTrashDirName, time.Now().Format("20060102"))
	if err := os.MkdirAll(trashDir, 0755); err != nil {
		return "", fmt.Errorf("创建本地回收站目录失败: %w", err)
	}

	dst := filepath.Join(trashDir, f.OrigName)
	if _, err := os.Stat(dst); err == nil {
		ext := filepath.Ext(f.OrigName)
		base := strings.TrimSuffix(f.OrigName, ext)
		for i := 1; ; i++ {
			candidate := filepath.Join(trashDir, fmt.Sprintf("%s-%d%s", base, i, ext))
			if _, err := os.Stat(candidate); err != nil {
				dst = candidate
				break
			}
		}
	}

	if err := os.Rename(f.OrigPath, dst); err != nil {
		return "", err
	}
	return dst, nil
}

// uploadFilesConcurrently 并发上传任务池
func (s *Syncer) uploadFilesConcurrently(files []scan.LocalFile) error {
	total := len(files)
	if total == 0 {
		return nil
	}
	batchStart := time.Now()

	workerCount := s.cfg.Workers
	if workerCount <= 0 {
		workerCount = 2
	}
	if workerCount > 8 {
		workerCount = 8
	}

	taskCh := make(chan scan.LocalFile, total)
	for _, f := range files {
		taskCh <- f
	}
	close(taskCh)

	thumbCfg := imageproc.ParseThumbLevel(s.cfg.ThumbLevel)
	fmt.Printf("[图片转码] 缩略图等级: %s (尺寸 ≤ %dpx, 质量 %d)\n",
		thumbCfg.Level, thumbCfg.MaxDimension, thumbCfg.Quality)

	var wg sync.WaitGroup
	var resultsMu sync.Mutex
	var lastResultAt time.Time
	var completedCount int
	var totalSavedBytes int64
	var failures []error
	recordFailure := func(err error) {
		resultsMu.Lock()
		failures = append(failures, err)
		lastResultAt = time.Now()
		resultsMu.Unlock()
	}

	for range workerCount {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for file := range taskCh {
				// 客户端转码与生成缩略图 (去 EXIF)
				processStart := time.Now()
				processed, err := imageproc.ProcessImage(file.OrigPath, thumbCfg)
				processTime := time.Since(processStart).Round(time.Millisecond)
				if err != nil {
					recordFailure(fmt.Errorf("处理图片 %s (转码耗时: %v): %w", file.OrigName, processTime, err))
					continue
				}

				// 上传到服务端
				params := api.UploadParams{
					Machine:   s.cfg.Machine,
					Key:       file.Key,
					OrigName:  file.OrigName,
					OrigSize:  file.OrigSize,
					OrigMtime: file.OrigMtime,
					FileData:  processed.JpegData,
					ThumbData: processed.ThumbData,
				}

				uploadStart := time.Now()
				retries, err := s.apiClient.Upload(params)
				uploadTime := time.Since(uploadStart).Round(time.Millisecond)
				timing := fmt.Sprintf("转码耗时: %v, 上传耗时: %v, 重试: %d 次", processTime, uploadTime, retries)
				if err != nil {
					recordFailure(fmt.Errorf("上传 %s (%s): %w", file.Key, timing, err))
					continue
				}

				resultsMu.Lock()
				completedCount++
				totalSavedBytes += max(0, file.OrigSize-int64(len(processed.JpegData)))
				fmt.Printf("[%d/%d] 上传成功: %s -> %s (原大小: %s, 转码后: %s, 缩略图: %s, %s)\n",
					completedCount, total, file.OrigName, file.Key,
					formatBytes(file.OrigSize),
					formatBytes(int64(len(processed.JpegData))),
					formatBytes(int64(len(processed.ThumbData))),
					timing,
				)
				lastResultAt = time.Now()
				resultsMu.Unlock()
			}
		}()
	}

	wg.Wait()
	finishedAt := time.Now()
	// Wait 也覆盖转码和上传，收尾只从最后一项结果记录完开始计时。
	timing := fmt.Sprintf("本批耗时: %v, 任务收尾: %v",
		finishedAt.Sub(batchStart).Round(time.Millisecond), finishedAt.Sub(lastResultAt).Round(time.Microsecond))

	if len(failures) > 0 {
		fmt.Printf("已上传 %d/%d 张，%d 张待重试 (%s)。\n", completedCount, total, len(failures), timing)
		return errors.Join(failures...)
	}
	fmt.Printf("✓ 共完成 %d 张截图上传，客户端压缩节省带宽: %s (%s)\n", completedCount, formatBytes(totalSavedBytes), timing)
	return nil
}

func formatTimestamp(ts int64) string {
	if ts <= 0 {
		return "无记录"
	}
	return time.Unix(ts, 0).Format("2006-01-02 15:04:05")
}

func formatBytes(b int64) string {
	if b <= 0 {
		return "0 B"
	}
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := int64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(b)/float64(div), "KMGTPE"[exp])
}
