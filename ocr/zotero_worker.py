"""Local file-based bridge for the Zotero OCR add-on. No HTTP or model keys."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from contextlib import contextmanager

sys.path.insert(0, str(Path(__file__).resolve().parent))
from core.pipeline import JobError, Options, run, file_sha256


@contextmanager
def worker_lock(job_root):
    """OS-owned lock releases on crashes; works across reader restarts."""
    lock = Path(job_root).parent / 'ocr-worker.lock'
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open('a+b') as handle:
        handle.seek(0)
        if os.name == 'nt':
            import msvcrt
            # Lock one byte even for a newly-created empty file.
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            handle.seek(0)
            if os.name == 'nt':
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def recover_jobs(job_root):
    """Only mark unfinished jobs interrupted when no OCR worker owns the lock."""
    try:
        with worker_lock(job_root):
            for state_path in Path(job_root).glob('*/state.json'):
                try:
                    state = json.loads(state_path.read_text(encoding='utf-8'))
                    if state.get('status') == 'running':
                        state.update(status='interrupted', message='上次识别被中断。再次开始可沿用已识别页面。')
                        atomic_json(state_path, state)
                except (OSError, ValueError):
                    continue
    except OSError:
        pass  # An existing worker can finish while Zotero restarts.


def launch(request_path):
    try:
        with worker_lock(Path(request_path).parent.parent):
            return perform_job(request_path)
    except OSError as exc:
        atomic_json(Path(request_path).parent / 'state.json',
                    {'status': 'failed', 'message': '无法启动 OCR（已有任务运行或目录不可写）：' + str(exc)})
        return 1


def atomic_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
    os.replace(tmp, path)


def perform_job(request_path, engine=None):
    request_path = Path(request_path).resolve()
    folder = request_path.parent
    state_path = folder / 'state.json'
    cancel_path = folder / 'cancel'
    state = {'status': 'running', 'message': '正在准备识别…', 'updatedAt': time.time(), 'pid': os.getpid()}

    def update(**values):
        state.update(values, updatedAt=time.time())
        atomic_json(state_path, state)

    def progress(event):
        if cancel_path.exists():
            raise KeyboardInterrupt
        messages = {'loading_engine': '正在加载本地 OCR 模型…',
                    'assembling': '正在写入不可见文字层…',
                    'verifying': '正在核对页面外观与文字位置…'}
        message = messages.get(event['event'], '正在识别…')
        if event['event'] == 'page':
            message = f"已处理 {event['done']}/{event['total']} 页（PDF 第 {event['page']} 页）"
            if event.get('resumed'):
                message += '，沿用已完成的识别'
        update(message=message, progress=event)

    try:
        request = json.loads(request_path.read_text(encoding='utf-8-sig'))
        source = Path(request['source']).resolve()
        if not source.is_file() or source.suffix.lower() != '.pdf':
            raise JobError('原附件不存在或不是本地 PDF，请先下载附件。')
        update()
        if cancel_path.exists():
            raise KeyboardInterrupt
        # Share immutable page checkpoints across page ranges for the same input.
        source_hash = file_sha256(source)
        cache_key = hashlib.sha256((source_hash + ':200').encode()).hexdigest()
        cache = folder.parent.parent / 'ocr-cache' / cache_key
        report = run(source, folder / 'result.pdf',
                     Options(pages=request.get('pages', ''), dpi=200, threads=4, work_dir=cache),
                     engine=engine, progress=progress)
        if cancel_path.exists():
            raise KeyboardInterrupt
        identity = {key: report.get(key) for key in
                    ('sourceSha256', 'requestedPages', 'coreVersion', 'dpi', 'engine')}
        result_key = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        update(status=('ready' if report.get('output') else 'noop') if report['ready'] else 'failed',
               message=report['message'], report=report, resultKey=result_key)
        return 0 if report['ready'] else 2
    except KeyboardInterrupt:
        update(status='cancelled', message='已取消。已识别页面已保留；再次处理原附件可继续。')
        return 130
    except Exception as exc:
        update(status='failed', message=str(exc) if isinstance(exc, JobError) else f'{type(exc).__name__}: {exc}')
        return 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--request', type=Path)
    group.add_argument('--recover', type=Path)
    args = parser.parse_args()
    sys.exit(launch(args.request) if args.request else recover_jobs(args.recover))
