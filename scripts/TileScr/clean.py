import os

folder = "tiles"

deleted_files = 0
deleted_dirs = 0

# Delete 0-byte files
for root, dirs, files in os.walk(folder):
    for file in files:
        path = os.path.join(root, file)

        try:
            if os.path.getsize(path) == 0:
                os.remove(path)
                print(f"Deleted file: {path}")
                deleted_files += 1
        except Exception as e:
            print(f"Error: {path} - {e}")

# Delete empty folders (bottom-up)
for root, dirs, files in os.walk(folder, topdown=False):
    try:
        if not os.listdir(root):
            os.rmdir(root)
            print(f"Deleted folder: {root}")
            deleted_dirs += 1
    except Exception:
        pass

print(f"\nDeleted {deleted_files} zero-byte files")
print(f"Deleted {deleted_dirs} empty folders")